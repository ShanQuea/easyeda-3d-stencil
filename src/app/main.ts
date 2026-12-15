import type { BoardData, Bounds, CutSheet, JigResult, Mesh, Pad, PadEdit, Paths, StencilParams, StencilResult } from '../core';
import type { LoadedBoard } from './host';
import type { Key, Lang } from './i18n';
import type { Marker, SceneItem } from './viewer';
import { applyNozzle, area, autoSheetSize, bounds, buildMesh, cutSheet, DEFAULT_PARAMS, difference, findEdit, generateJig, generateStencil, loadBoard, NOZZLE_PRESETS, NOZZLE_RANGE, nozzlePreset, pickPad, setPadEdits, splitPads, to3mf, toDxf, toMm, toStep, toStl, toSvg } from '../core';
import { demoGerbers } from '../core/demo';
import { DOCK_MAX } from '../window';
import { dockWindow, hostLanguage, inEda, readBoardThickness, readFiles, readFromEda, saveFile } from './host';
import { getLang, setLang, t } from './i18n';
import { flipOnto, Viewer } from './viewer';

const STORAGE_KEY = 'easyeda-3d-stencil.params';
const GROUPS_KEY = 'easyeda-3d-stencil.groups';
const PADS_KEY = 'easyeda-3d-stencil.pads';
// 手动改孔的记录按板子存，留最近这么多块
const PADS_BOARDS = 30;
// PLA 密度（g/mm³），估用料
const PLA_DENSITY = 1.24e-3;
const PAD_HEIGHT = 0.035;

const COLORS = {
	stencil: [0.92, 0.93, 0.95] as [number, number, number],
	board: [0.06, 0.36, 0.23] as [number, number, number],
	pad: [0.86, 0.69, 0.32] as [number, number, number],
	jig: [0.42, 0.5, 0.62] as [number, number, number],
	steel: [0.78, 0.8, 0.84] as [number, number, number],
	narrow: '#ff5d5d',
	web: '#ffb020',
	strip: '#3ecf8e',
};

type ViewMode = 'print' | 'cut' | 'assembled';
type ExportFormat = 'stl' | '3mf' | 'step' | 'dxf' | 'svg';

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

let params: StencilParams = loadParams();
let board: { name: string; data: BoardData } | undefined;
let result: StencilResult | undefined;
// 钢网架模式算的是架子，不是钢网，两套结果分开放
let jig: JigResult | undefined;
// 切割图的视口（SVG 坐标，单位 µm），换板子时复位
let cutHome = { x: 0, y: 0, w: 1, h: 1 };
let cutBox = { ...cutHome };
let viewMode: ViewMode = 'print';
let viewer: Viewer | undefined;
let autoThickness: number | undefined;
let pending = 0;
// 点了「自定义」还没输数值时也要显示输入框
let customNozzle = false;
// 问题列表每类点到第几处了
const focusIndex = new Map<string, number>();
// 当前板子当前这面的焊盘（Gerber 原坐标），和手动改孔的记录
let pads: { key: string; list: Pad[] } | undefined;
let padEdits: PadEdit[] = [];
// 开孔图里选中的焊盘（currentPads 的下标）
let selected = new Set<number>();

function loadParams(): StencilParams {
	try {
		const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
		const merged = { ...DEFAULT_PARAMS };
		// 只认类型对得上的字段，免得旧版本存的东西把界面搞坏
		for (const key of Object.keys(DEFAULT_PARAMS) as Array<keyof StencilParams>) {
			if (typeof saved[key] === typeof DEFAULT_PARAMS[key]) {
				(merged as Record<string, unknown>)[key] = saved[key];
			}
		}
		return merged;
	}
	catch {
		return { ...DEFAULT_PARAMS };
	}
}

function saveParams(): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(params));
	}
	catch {
		// 隐私模式之类的存不了就算了
	}
}

function padsKey(): string {
	return board ? `${board.name}|${params.side}` : '';
}

function currentPads(): Pad[] {
	const key = padsKey();
	if (!board) {
		return [];
	}
	if (pads?.key !== key) {
		pads = { key, list: splitPads(board.data.paste[params.side]) };
	}
	return pads.list;
}

function readAllEdits(): Record<string, PadEdit[]> {
	try {
		const saved = JSON.parse(localStorage.getItem(PADS_KEY) ?? '{}') as Record<string, unknown>;
		const out: Record<string, PadEdit[]> = {};
		for (const [key, list] of Object.entries(saved)) {
			if (Array.isArray(list)) {
				out[key] = list.filter((e): e is PadEdit => [e?.x, e?.y, e?.scale].every(v => typeof v === 'number' && Number.isFinite(v)));
			}
		}
		return out;
	}
	catch {
		return {};
	}
}

function loadEdits(): void {
	padEdits = board ? readAllEdits()[padsKey()] ?? [] : [];
	selected = new Set();
}

function saveEdits(): void {
	if (!board) {
		return;
	}
	const all = readAllEdits();
	const key = padsKey();
	delete all[key];
	if (padEdits.length) {
		all[key] = padEdits;
	}
	// 后写的排在后面，超了就丢最早的
	const entries = Object.entries(all).slice(-PADS_BOARDS);
	try {
		localStorage.setItem(PADS_KEY, JSON.stringify(Object.fromEntries(entries)));
	}
	catch {
		// 存不了就只在这次打开里有效
	}
}

function editPads(indices: Iterable<number>, scale: number): void {
	padEdits = setPadEdits(padEdits, currentPads(), indices, scale);
	saveEdits();
	schedule(true);
}

function resetEdits(): void {
	padEdits = [];
	selected = new Set();
	saveEdits();
	schedule(true);
}

function fmt(value: number, digits = 2): string {
	return String(Math.round(value * 10 ** digits) / 10 ** digits);
}

function toast(message: string, bad = false): void {
	const el = $('#toast');
	el.textContent = message;
	el.classList.toggle('bad', bad);
	el.hidden = false;
	clearTimeout(Number(el.dataset.timer));
	el.dataset.timer = String(setTimeout(() => (el.hidden = true), bad ? 6000 : 2500));
}

function busy(text: string | undefined): void {
	$('#busy').hidden = !text;
	$('#busy-text').textContent = text ?? '';
}

// 把 params 的值刷到界面上
function syncControls(): void {
	for (const el of Array.from(document.querySelectorAll<HTMLInputElement>('input[data-param]'))) {
		const value = params[el.dataset.param as keyof StencilParams];
		if (el.type === 'checkbox') {
			el.checked = Boolean(value);
		}
		else if (document.activeElement !== el) {
			el.value = 'auto' in el.dataset && !value ? '' : String(Math.round(Number(value) * scaleOf(el) * 1000) / 1000);
		}
	}
	const auto = board ? autoSheetSize(board.data.board) : undefined;
	$<HTMLInputElement>('input[data-param="sheetWidth"]').placeholder = auto ? String(auto.w) : t('auto');
	$<HTMLInputElement>('input[data-param="sheetHeight"]').placeholder = auto ? String(auto.h) : t('auto');
	const margins = jig?.model.margins;
	$('#align-hint').textContent = params.sheetAlign === 'center'
		? t('align.center', margins ? fmt(margins.left, 1) : '–', margins ? fmt(margins.bottom, 1) : '–')
		: t(params.sheetAlign === 'measure' ? 'align.measure' : 'align.free');
	for (const group of Array.from(document.querySelectorAll<HTMLElement>('.segmented[data-param]'))) {
		const value = String(params[group.dataset.param as keyof StencilParams]);
		for (const button of Array.from(group.querySelectorAll('button'))) {
			button.classList.toggle('on', button.dataset.value === value);
		}
	}
	for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-when]'))) {
		const [key, values] = el.dataset.when!.split('=');
		el.hidden = !values.split(',').includes(String(params[key as keyof StencilParams]));
	}
	$('#frame-width-label').textContent = t(params.frameMode === 'none' ? 'frameWidth.none' : 'frameWidth');

	const isPreset = NOZZLE_PRESETS.some(p => Math.abs(p.nozzle - params.nozzle) < 1e-6);
	const custom = customNozzle || !isPreset;
	for (const button of Array.from($('#nozzle-pick').querySelectorAll('button'))) {
		const value = button.dataset.value!;
		button.classList.toggle('on', value === 'custom' ? custom : !custom && Number(value) === params.nozzle);
	}
	$('#nozzle-custom').hidden = !custom;
	const nozzleInput = $<HTMLInputElement>('#nozzle-input');
	if (document.activeElement !== nozzleInput) {
		nozzleInput.value = String(params.nozzle);
	}

	const preset = nozzlePreset(params.nozzle);
	$('#nozzle-hint').textContent = t('nozzle.hint', preset.layerHeight, preset.lineWidth, preset.minPitch);
	let changed = false;
	for (const key of ['thickness', 'compensation', 'clearance'] as const) {
		const differs = Math.abs(params[key] - preset[key]) > 1e-9;
		changed ||= differs;
		document.querySelector(`input[data-param="${key}"]`)?.parentElement?.classList.toggle('changed', differs);
	}
	$('#nozzle-reset').hidden = !changed;

	const note = $('#thickness-note');
	note.hidden = autoThickness === undefined || params.frameMode === 'none';
	note.textContent = autoThickness === undefined ? '' : t('boardThickness.auto', autoThickness);

	for (const button of Array.from($('#view-mode').querySelectorAll('button'))) {
		button.classList.toggle('on', button.dataset.value === viewMode);
	}
	$('#view-issues').hidden = viewMode === 'cut' || params.method === 'jig';
	$('#view-cut').textContent = t(params.method === 'laser' ? 'view.cut' : 'view.pads');
}

function bindControls(): void {
	for (const el of Array.from(document.querySelectorAll<HTMLInputElement>('input[data-param]'))) {
		el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
			const key = el.dataset.param as keyof StencilParams;
			if (el.type === 'checkbox') {
				setParam(key, el.checked);
				return;
			}
			const value = Number(el.value);
			if (el.value === '' && 'auto' in el.dataset) {
				setParam(key, 0);
				return;
			}
			if (el.value === '' || !Number.isFinite(value)) {
				return;
			}
			setParam(key, Math.min(Number(el.max), Math.max(Number(el.min), value)) / scaleOf(el));
		});
		// 输到一半的值不去动它，失焦时再规整
		el.addEventListener('blur', syncControls);
	}
	for (const group of Array.from(document.querySelectorAll<HTMLElement>('.segmented[data-param]'))) {
		group.addEventListener('click', (e) => {
			const value = (e.target as HTMLElement).closest('button')?.dataset.value;
			if (value === undefined) {
				return;
			}
			setParam(group.dataset.param as keyof StencilParams, value);
		});
	}
	$('#nozzle-pick').addEventListener('click', (e) => {
		const value = (e.target as HTMLElement).closest('button')?.dataset.value;
		if (value === 'custom') {
			customNozzle = true;
			syncControls();
			$<HTMLInputElement>('#nozzle-input').focus();
		}
		else if (value) {
			customNozzle = false;
			params = applyNozzle(params, Number(value));
			changed();
		}
	});
	// 喷嘴一改会连带厚度、补偿一起换，等输完再算
	const nozzleInput = $<HTMLInputElement>('#nozzle-input');
	nozzleInput.addEventListener('change', () => {
		const value = Number(nozzleInput.value);
		if (nozzleInput.value !== '' && Number.isFinite(value)) {
			params = applyNozzle(params, Math.min(NOZZLE_RANGE.max, Math.max(NOZZLE_RANGE.min, value)));
			changed();
		}
	});
	nozzleInput.addEventListener('blur', syncControls);

	const open = loadGroups();
	for (const details of Array.from(document.querySelectorAll<HTMLDetailsElement>('details[data-group]'))) {
		const key = details.dataset.group!;
		if (key in open) {
			details.open = open[key];
		}
		details.addEventListener('toggle', () => {
			open[key] = details.open;
			try {
				localStorage.setItem(GROUPS_KEY, JSON.stringify(open));
			}
			catch {
				// 存不了就算了
			}
		});
	}

	$('#nozzle-reset').addEventListener('click', () => {
		params = applyNozzle(params, params.nozzle);
		changed();
	});
}

function scaleOf(el: HTMLElement): number {
	return Number(el.dataset.scale ?? 1);
}

function loadGroups(): Record<string, boolean> {
	try {
		return JSON.parse(localStorage.getItem(GROUPS_KEY) ?? '{}') as Record<string, boolean>;
	}
	catch {
		return {};
	}
}

function setParam(key: keyof StencilParams, value: unknown): void {
	const side = params.side;
	params = normalize({ ...params, [key]: value });
	if (params.side !== side) {
		loadEdits();
	}
	changed();
}

// 激光切的是平片，没有围框可选；钢网架没有开孔图
function normalize(next: StencilParams): StencilParams {
	if (next.method === 'laser' && (next.frameMode === 'full' || next.frameMode === 'corners')) {
		next = { ...next, frameMode: 'none' };
	}
	if (!['full', 'corners', 'none'].includes(next.frameMode)) {
		next = { ...next, frameMode: 'full' };
	}
	if (next.method === 'laser' && viewMode === 'print') {
		viewMode = 'cut';
	}
	if (next.method === 'jig' && viewMode === 'cut') {
		viewMode = 'print';
	}
	return next;
}

function changed(): void {
	saveParams();
	syncControls();
	schedule(true);
}

function schedule(keepCamera: boolean): void {
	const ticket = ++pending;
	if (!board) {
		return;
	}
	busy(t('busy'));
	// 先让「计算中」画出来，顺便给连续输入做个防抖
	setTimeout(() => {
		if (ticket !== pending) {
			return;
		}
		try {
			result = undefined;
			jig = undefined;
			if (params.method === 'jig') {
				jig = generateJig(board!.data, params);
			}
			else {
				result = generateStencil(board!.data, params, padEdits);
			}
		}
		catch (error) {
			result = undefined;
			jig = undefined;
			toast(t('error.failed', String((error as Error).message ?? error)), true);
		}
		busy(undefined);
		refresh(keepCamera);
	}, 120);
}

let preview: { key: string; board: Mesh; pads: Mesh } | undefined;

function refresh(keepCamera: boolean): void {
	for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-export]'))) {
		button.disabled = !result && !jig;
	}
	// 自动尺寸、居中边距这些提示要等算完才知道
	syncControls();
	$('#drop').classList.toggle('loaded', Boolean(board));
	$('#source-name').textContent = board ? board.name : t('source.none');
	renderStats();
	renderChecks();
	renderScene(keepCamera);
}

function renderScene(keepCamera: boolean): void {
	if (!viewer) {
		return;
	}
	renderCut();
	if (jig) {
		renderJig(keepCamera);
		return;
	}
	if (!result) {
		viewer.setScene([], [], true);
		return;
	}
	const { model, mesh, analysis } = result;
	const assembled = viewMode === 'assembled';
	const items: SceneItem[] = [];
	const lift = params.boardThickness + params.thickness;

	if (assembled) {
		// 板子和焊盘只跟外形、开孔有关，改别的参数不用重建
		const key = JSON.stringify([params.side, params.boardThickness, params.compensation, params.keepWebs, params.mergeRows, params.stripPaste, params.nozzle, board?.name, model.apertures.length, padEdits]);
		if (preview?.key !== key) {
			preview = {
				key,
				board: buildMesh([{ paths: model.board, height: params.boardThickness }]),
				pads: buildMesh([{ paths: model.apertures, height: PAD_HEIGHT }]),
			};
		}
		items.push({ mesh: preview.board, color: COLORS.board, matrix: flipOnto(params.boardThickness) });
		items.push({ mesh: preview.pads, color: COLORS.pad, matrix: flipOnto(params.boardThickness + PAD_HEIGHT) });
		items.push({ mesh, color: COLORS.stencil, matrix: flipOnto(lift) });
	}
	else {
		items.push({ mesh, color: COLORS.stencil });
	}

	const markers: Marker[] = [
		...analysis.issues.map(issue => ({ position: place(issue), color: issue.kind === 'narrowAperture' ? COLORS.narrow : COLORS.web })),
		...(params.mergeRows ? model.strips.map(strip => ({ position: place(strip), color: COLORS.strip })) : []),
	];
	viewer.showGrid = !assembled;
	viewer.setScene(items, markers, keepCamera);
}

function renderCut(): void {
	const view = $('#cut-view');
	view.hidden = viewMode !== 'cut' || !result;
	if (view.hidden || !result) {
		return;
	}
	const sheet = cutSheet(result.model);
	const box = bounds([...sheet.outline, ...sheet.apertures])!;
	const pad = 1500;
	const home = { x: box.minX - pad, y: -box.maxY - pad, w: box.maxX - box.minX + pad * 2, h: box.maxY - box.minY + pad * 2 };
	if (JSON.stringify(home) !== JSON.stringify(cutHome)) {
		cutHome = home;
		cutBox = { ...home };
	}
	// 片子填浅色、开孔挖空；描边不随缩放变粗，放大看细间距也清楚
	const d = (paths: CutSheet['outline']) => cutPath(paths);
	const line = 'fill="none" vector-effect="non-scaling-stroke" stroke-linejoin="round"';
	// 改过的孔画出原焊盘的虚线轮廓，选中的另外一层高亮，框选时只刷那一层
	const edited = currentPads().filter(pad => findEdit(padEdits, pad)).flatMap(pad => toCut(pad.paths));
	$('#cut-svg').innerHTML = `<path d="${d([...sheet.outline, ...sheet.apertures])}" fill="#dfe4ea" fill-rule="evenodd"/>`
		+ `<path d="${d(sheet.outline)}" ${line} stroke="#2f6fe0" stroke-width="1.5"/>`
		+ `<path d="${d(sheet.apertures)}" ${line} stroke="#e5484d" stroke-width="1"/>`
		+ `<path d="${d(edited)}" ${line} stroke="#6b7486" stroke-width="1" stroke-dasharray="4 3"/>`
		+ `<path id="cut-selected" ${line.replace('fill="none"', 'fill="#4c9dff" fill-opacity="0.25"')} stroke="#4c9dff" stroke-width="2"/>`;
	applyCutBox();
	renderSelection();
}

function cutPath(paths: Paths): string {
	return paths.map(path => `M${path.map(p => `${p.X} ${-p.Y}`).join('L')}Z`).join('');
}

function renderSelection(): void {
	const list = currentPads();
	document.getElementById('cut-selected')?.setAttribute('d', cutPath([...selected].flatMap(i => list[i] ? toCut(list[i].paths) : [])));
	renderPadPanel();
}

function select(next: Set<number>): void {
	selected = next;
	renderSelection();
}

// Gerber 原坐标 ↔ 开孔图坐标。开孔图 = 模型再左右镜像（从刷锡那面看）
function toCut(paths: Paths): Paths {
	const { mirrored, shift } = result!.model;
	return paths.map(path => path.map(p => ({ X: -((mirrored ? -p.X : p.X) + shift.x), Y: p.Y + shift.y })).reverse());
}

function fromCut(x: number, y: number): { x: number; y: number } {
	const { mirrored, shift } = result!.model;
	const mx = -x - shift.x;
	return { x: mirrored ? -mx : mx, y: y - shift.y };
}

function renderPadPanel(): void {
	const panel = $('#pad-panel');
	const list = currentPads();
	const picked = [...selected].filter(i => list[i]);
	panel.hidden = !picked.length || viewMode !== 'cut';
	if (panel.hidden) {
		return;
	}
	if (picked.length === 1) {
		const box = bounds(list[picked[0]].paths)!;
		$('#pad-title').textContent = t('pad.title', fmt(toMm(box.maxX - box.minX)), fmt(toMm(box.maxY - box.minY)));
	}
	else {
		$('#pad-title').textContent = t('pad.count', picked.length);
	}
	const scales = picked.map(i => findEdit(padEdits, list[i])?.scale ?? 1);
	const offCount = scales.filter(k => k <= 0).length;
	const off = $<HTMLInputElement>('#pad-off');
	off.checked = offCount === scales.length;
	off.indeterminate = offCount > 0 && offCount < scales.length;
	// 开着的孔大小都一样才显示数值，不一样就空着
	const open = scales.filter(k => k > 0);
	const same = open.length > 0 && open.every(k => k === open[0]);
	for (const id of ['#pad-scale', '#pad-range']) {
		const input = $<HTMLInputElement>(id);
		input.disabled = !open.length;
		if (document.activeElement !== input) {
			input.value = same ? String(Math.round(open[0] * 100)) : id === '#pad-range' ? '100' : '';
		}
	}
	$<HTMLInputElement>('#pad-scale').placeholder = same ? '' : t('pad.mixed');
	$('#pad-reset').hidden = scales.every(k => k >= 1);
}

function bindPadPanel(): void {
	const panel = $('#pad-panel');
	// 面板上的操作别被当成拖动开孔图
	for (const type of ['pointerdown', 'wheel', 'dblclick', 'contextmenu'] as const) {
		panel.addEventListener(type, e => e.stopPropagation());
	}
	$('#pad-close').addEventListener('click', () => select(new Set()));
	window.addEventListener('keydown', (e) => {
		if (viewMode !== 'cut' || !result || (e.target as HTMLElement).closest('input, textarea')) {
			return;
		}
		if (e.key === 'Escape' && selected.size) {
			select(new Set());
		}
		else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			select(new Set(currentPads().keys()));
		}
		else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.size) {
			e.preventDefault();
			editPads(selected, 0);
		}
	});
	$<HTMLInputElement>('#pad-off').addEventListener('change', (e) => {
		if ((e.target as HTMLInputElement).checked) {
			editPads(selected, 0);
			return;
		}
		// 取消「不开」只恢复不开的那些，缩过的保持原样
		const list = currentPads();
		const value = Number($<HTMLInputElement>('#pad-scale').value) / 100;
		editPads([...selected].filter(i => list[i] && (findEdit(padEdits, list[i])?.scale ?? 1) <= 0), value > 0 ? value : 1);
	});
	const onScale = (input: HTMLInputElement, live: boolean): void => {
		const value = Number(input.value);
		if (input.value === '' || !Number.isFinite(value)) {
			return;
		}
		const clamped = Math.min(100, Math.max(30, value));
		$<HTMLInputElement>(input.id === 'pad-range' ? '#pad-scale' : '#pad-range').value = String(clamped);
		if (live) {
			// 不开的孔不跟着改大小
			const list = currentPads();
			editPads([...selected].filter(i => list[i] && (findEdit(padEdits, list[i])?.scale ?? 1) > 0), clamped / 100);
		}
	};
	const scaleInput = $<HTMLInputElement>('#pad-scale');
	scaleInput.addEventListener('input', () => onScale(scaleInput, true));
	scaleInput.addEventListener('blur', renderPadPanel);
	const range = $<HTMLInputElement>('#pad-range');
	range.addEventListener('input', () => onScale(range, false));
	range.addEventListener('change', () => onScale(range, true));
	$('#pad-reset').addEventListener('click', () => editPads(selected, 1));
}

function applyCutBox(): void {
	$('#cut-svg').setAttribute('viewBox', `${cutBox.x} ${cutBox.y} ${cutBox.w} ${cutBox.h}`);
}

function bindCutView(): void {
	const view = $('#cut-view');
	const svg = $('#cut-svg') as unknown as SVGSVGElement;
	const toSvg = (x: number, y: number) => new DOMPoint(x, y).matrixTransform(svg.getScreenCTM()!.inverse());
	view.addEventListener('wheel', (e) => {
		e.preventDefault();
		const k = Math.exp(e.deltaY * 0.0015);
		const w = Math.min(cutHome.w * 2, Math.max(cutHome.w / 60, cutBox.w * k));
		const f = w / cutBox.w;
		// 鼠标下面那一点不动
		const p = toSvg(e.clientX, e.clientY);
		cutBox = { x: p.x - (p.x - cutBox.x) * f, y: p.y - (p.y - cutBox.y) * f, w, h: cutBox.h * f };
		applyCutBox();
	}, { passive: false });
	// 左键：点选 / 框选（Ctrl、Shift 追加）；右键、中键、触屏：平移
	const marquee = $('#marquee');
	let drag: { mode: 'pan' | 'select'; x: number; y: number; lastX: number; lastY: number; additive: boolean; base: Set<number>; boxes?: Bounds[]; boxing: boolean } | undefined;
	view.addEventListener('contextmenu', e => e.preventDefault());
	view.addEventListener('pointerdown', (e) => {
		const pan = e.pointerType === 'touch' || e.button === 1 || e.button === 2;
		if (!pan && e.button !== 0) {
			return;
		}
		e.preventDefault();
		const additive = e.ctrlKey || e.metaKey || e.shiftKey;
		drag = { mode: pan ? 'pan' : 'select', x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, additive, base: additive ? new Set(selected) : new Set(), boxing: false };
		view.setPointerCapture(e.pointerId);
		if (pan) {
			view.classList.add('dragging');
		}
	});
	view.addEventListener('pointermove', (e) => {
		if (!drag) {
			return;
		}
		if (drag.mode === 'pan') {
			const unit = 1 / svg.getScreenCTM()!.a;
			cutBox.x -= (e.clientX - drag.lastX) * unit;
			cutBox.y -= (e.clientY - drag.lastY) * unit;
			drag.lastX = e.clientX;
			drag.lastY = e.clientY;
			applyCutBox();
			return;
		}
		if (!drag.boxing && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 4) {
			return;
		}
		if (!result) {
			return;
		}
		if (!drag.boxing) {
			drag.boxing = true;
			// 开孔图坐标下每个焊盘的外接框，拖的时候反复用
			drag.boxes = currentPads().map(pad => bounds(toCut(pad.paths))!);
			marquee.hidden = false;
		}
		const rect = view.getBoundingClientRect();
		const left = Math.min(drag.x, e.clientX);
		const top = Math.min(drag.y, e.clientY);
		Object.assign(marquee.style, { left: `${left - rect.left}px`, top: `${top - rect.top}px`, width: `${Math.abs(e.clientX - drag.x)}px`, height: `${Math.abs(e.clientY - drag.y)}px` });
		const a = toSvg(left, top);
		const b = toSvg(Math.max(drag.x, e.clientX), Math.max(drag.y, e.clientY));
		// 屏幕往下是 SVG 的 +y，开孔图的 -y
		const minX = a.x;
		const maxX = b.x;
		const minY = -b.y;
		const maxY = -a.y;
		const next = new Set(drag.base);
		for (const [i, box] of drag.boxes!.entries()) {
			if (box.maxX >= minX && box.minX <= maxX && box.maxY >= minY && box.minY <= maxY) {
				next.add(i);
			}
		}
		select(next);
	});
	const end = (): void => {
		drag = undefined;
		marquee.hidden = true;
		view.classList.remove('dragging');
	};
	view.addEventListener('pointerup', (e) => {
		const state = drag;
		end();
		if (!state || state.mode !== 'select' || state.boxing || !result) {
			return;
		}
		// 没拖动就是点击：点中的孔单选，Ctrl/Shift 时加减；点空白处清空（追加模式下不动）
		const p = toSvg(e.clientX, e.clientY);
		const raw = fromCut(p.x, -p.y);
		const hit = pickPad(currentPads(), raw.x, raw.y, 6 / svg.getScreenCTM()!.a);
		if (!state.additive) {
			select(hit >= 0 ? new Set([hit]) : new Set());
			return;
		}
		if (hit >= 0) {
			const next = new Set(selected);
			if (next.has(hit)) {
				next.delete(hit);
			}
			else {
				next.add(hit);
			}
			select(next);
		}
	});
	view.addEventListener('pointercancel', end);
	view.addEventListener('dblclick', (e) => {
		// 双击孔是在选孔，双击空白处才复位
		const p = toSvg(e.clientX, e.clientY);
		const raw = result && fromCut(p.x, -p.y);
		if (raw && pickPad(currentPads(), raw.x, raw.y, 6 / svg.getScreenCTM()!.a) >= 0) {
			return;
		}
		cutBox = { ...cutHome };
		applyCutBox();
	});
}

function moved(dz: number): Float32Array {
	const m = new Float32Array(16);
	m[0] = m[5] = m[10] = m[15] = 1;
	m[14] = dz;
	return m;
}

let jigPreview: { key: string; board: Mesh; pads: Mesh; sheet: Mesh } | undefined;

// 架子本身就是使用姿态；装配预览再把板子放进凹槽、钢网片放进钢网槽
function renderJig(keepCamera: boolean): void {
	const { model, mesh } = jig!;
	const items: SceneItem[] = [{ mesh, color: COLORS.jig }];
	if (viewMode === 'assembled') {
		const key = JSON.stringify([params.side, params.boardThickness, params.sheetThickness, model.sheetSize, model.margins, board?.name]);
		if (jigPreview?.key !== key) {
			jigPreview = {
				key,
				board: buildMesh([{ paths: model.board, height: params.boardThickness }]),
				pads: buildMesh([{ paths: model.apertures, height: PAD_HEIGHT }]),
				sheet: buildMesh([{ paths: difference(model.sheet, model.apertures), height: params.sheetThickness }]),
			};
		}
		const boardTop = model.top + 0.05;
		items.push({ mesh: jigPreview.board, color: COLORS.board, matrix: moved(boardTop - params.boardThickness) });
		items.push({ mesh: jigPreview.pads, color: COLORS.pad, matrix: moved(boardTop - PAD_HEIGHT + 0.01) });
		items.push({ mesh: jigPreview.sheet, color: COLORS.steel, matrix: moved(boardTop) });
	}
	viewer!.showGrid = viewMode !== 'assembled';
	viewer!.setScene(items, [], keepCamera);
}

// 问题点在当前视图里的位置：装配预览是翻过来扣在板上的
function place(point: { x: number; y: number }): [number, number, number] {
	return viewMode === 'assembled' ? [-point.x, point.y, params.boardThickness + params.thickness] : [point.x, point.y, params.thickness];
}

function focusNext(key: string, points: Array<{ x: number; y: number }>): void {
	if (!viewer || !points.length) {
		return;
	}
	const i = ((focusIndex.get(key) ?? -1) + 1) % points.length;
	focusIndex.set(key, i);
	viewer.showMarkers = true;
	$('#view-issues').classList.add('on');
	viewer.focus(place(points[i]));
}

function renderStats(): void {
	const el = $('#stats');
	el.textContent = '';
	const rows: Array<[Key, string]> = [];
	if (jig) {
		const { model } = jig;
		const volume = model.regions.reduce((sum, r) => sum + area(r.paths) * r.height, 0);
		rows.push(
			['stat.size', `${fmt(model.width, 1)} × ${fmt(model.depth, 1)} × ${fmt(model.height)} mm`],
			['stat.sheet', `${fmt(model.sheetSize.w, 1)} × ${fmt(model.sheetSize.h, 1)} mm`],
			['stat.filament', t('stat.filament.value', fmt(volume * PLA_DENSITY, 1))],
		);
	}
	else if (result) {
		rows.push(...statRows(result));
	}
	for (const [key, value] of rows) {
		const div = document.createElement('div');
		const dt = document.createElement('dt');
		const dd = document.createElement('dd');
		dt.textContent = t(key);
		dd.textContent = value;
		div.append(dt, dd);
		el.append(div);
	}
}

function statRows({ analysis }: StencilResult): Array<[Key, string]> {
	const rows: Array<[Key, string]> = [
		['stat.size', `${fmt(analysis.width, 1)} × ${fmt(analysis.depth, 1)} × ${fmt(analysis.height)} mm`],
		['stat.apertures', String(analysis.apertureCount)],
		['stat.paste', `${fmt(analysis.pasteVolume, 1)} mm³`],
	];
	if (params.method === 'print') {
		rows.push(['stat.filament', t('stat.filament.value', fmt(analysis.volume * PLA_DENSITY, 1))]);
	}
	return rows;
}

interface CheckItem {
	level: 'ok' | 'warn' | 'bad' | 'info';
	text: string;
	note?: string;
	points?: Array<{ x: number; y: number }>;
	action?: { label: string; run: () => void };
}

function renderChecks(): void {
	const list = $('#checks');
	list.textContent = '';
	const items: CheckItem[] = [];
	if (board && jig) {
		items.push(...collectJigChecks(board.data, jig));
	}
	else if (board && result) {
		items.push(...collectChecks(board.data, result));
	}
	else {
		items.push({ level: 'info', text: t('source.none') });
	}
	for (const [index, item] of items.entries()) {
		const li = document.createElement('li');
		li.className = item.level;
		const text = document.createElement('span');
		text.textContent = item.text;
		li.append(text);
		if (item.note) {
			const note = document.createElement('small');
			note.textContent = item.note;
			li.append(note);
		}
		if (item.points?.length) {
			li.classList.add('locate');
			li.title = t('check.focus');
			li.addEventListener('click', () => focusNext(String(index), item.points!));
		}
		if (item.action) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'primary small';
			button.textContent = item.action.label;
			button.addEventListener('click', (e) => {
				e.stopPropagation();
				item.action!.run();
			});
			li.append(button);
		}
		list.append(li);
	}
}

function outlineChecks(data: BoardData): CheckItem[] {
	const items: CheckItem[] = [];
	const method = data.outlineMethod;
	if (method === 'bbox' || method === 'stroke' || method === 'none') {
		items.push({ level: method === 'stroke' ? 'warn' : 'bad', text: t(`check.outline.${method}`) });
	}
	for (const warning of data.warnings.slice(0, 3)) {
		items.push({ level: 'warn', text: t('check.gerber', warning) });
	}
	return items;
}

function collectJigChecks(data: BoardData, { model }: JigResult): CheckItem[] {
	const items = outlineChecks(data);
	if (!model.fits) {
		items.push({ level: 'bad', text: t('check.sheetSmall', fmt(model.sheetSize.w, 1), fmt(model.sheetSize.h, 1)) });
	}
	items.push({ level: 'info', text: t('check.jig', fmt(model.sheetSize.w, 1), fmt(model.sheetSize.h, 1), fmt(model.height - model.top)) });
	if (params.secondSide) {
		items.push({ level: 'info', text: t('check.second', fmt(model.floor - 0.5, 1)) });
	}
	if (!items.some(i => i.level === 'bad' || i.level === 'warn')) {
		items.unshift({ level: 'ok', text: t('check.ok') });
	}
	return items;
}

function collectChecks(data: BoardData, { analysis, model, edited }: StencilResult): CheckItem[] {
	const items: CheckItem[] = [];
	const issues = (kind: string) => analysis.issues.filter(i => i.kind === kind);
	if (!analysis.apertureCount) {
		items.push({ level: 'bad', text: t('check.noPaste') });
	}
	const method = data.outlineMethod;
	if (method === 'bbox' || method === 'stroke' || method === 'none') {
		items.push({ level: method === 'stroke' ? 'warn' : 'bad', text: t(`check.outline.${method}`) });
	}
	if (params.method === 'laser') {
		items.push({ level: 'info', text: t('check.laser', analysis.apertureCount) });
	}
	const { off, scaled } = edited;
	if (off + scaled) {
		items.push({ level: 'info', text: t('check.edited', off + scaled, off, scaled), action: { label: t('check.edited.action'), run: resetEdits } });
	}
	if (model.strips.length && !params.mergeRows && params.method === 'print') {
		const pitch = Math.min(...model.strips.map(s => s.pitch));
		items.push({
			level: 'warn',
			text: t('check.strips', model.strips.length, fmt(pitch), params.nozzle),
			points: model.strips,
			action: { label: t('check.strips.action'), run: () => setParam('mergeRows', true) },
		});
	}
	if (model.strips.length && params.mergeRows && params.method === 'print') {
		items.push({ level: 'info', text: t('check.merged', model.strips.length, Math.round(params.stripPaste * 100)), note: t('check.merged.note'), points: model.strips });
	}
	if (analysis.narrowApertures) {
		items.push({ level: 'bad', text: t('check.narrow', analysis.narrowApertures, fmt(analysis.minOpening), params.nozzle), points: issues('narrowAperture') });
	}
	if (analysis.thinWebs) {
		items.push({ level: 'warn', text: t('check.web', analysis.thinWebs, fmt(analysis.minWeb)), points: issues('thinWeb') });
	}
	if (model.webFix.count) {
		items.push({ level: 'info', text: t('check.webFix', model.webFix.count, params.nozzle) });
	}
	if ((params.frameMode === 'full' || params.frameMode === 'corners') && model.frameHeight < 0.4) {
		items.push({ level: 'warn', text: t('check.frameLow', fmt(model.frameHeight)) });
	}
	for (const warning of data.warnings.slice(0, 3)) {
		items.push({ level: 'warn', text: t('check.gerber', warning) });
	}
	if (!items.some(i => i.level === 'bad' || i.level === 'warn')) {
		items.unshift({ level: 'ok', text: t('check.ok') });
	}
	return items;
}

function useBoard(loaded: LoadedBoard): void {
	board = { name: loaded.name, data: loadBoard(loaded.sources) };
	preview = undefined;
	pads = undefined;
	if (!board.data.paste[params.side].length && board.data.paste[params.side === 'top' ? 'bottom' : 'top'].length) {
		// 这一面没东西而另一面有，直接切过去
		params = { ...params, side: params.side === 'top' ? 'bottom' : 'top' };
		syncControls();
	}
	loadEdits();
	schedule(false);
}

async function loadFromEda(): Promise<void> {
	busy(t('busy.eda'));
	try {
		const loaded = await readFromEda();
		if (!loaded) {
			busy(undefined);
			toast(t('error.noGerber'), true);
			return;
		}
		autoThickness = await readBoardThickness();
		if (autoThickness !== undefined) {
			params = { ...params, boardThickness: autoThickness };
			saveParams();
		}
		syncControls();
		useBoard(loaded);
	}
	catch (error) {
		busy(undefined);
		toast(`${t('error.noGerber')} ${String((error as Error).message ?? '')}`, true);
	}
}

async function loadFiles(files: File[]): Promise<void> {
	if (!files.length) {
		return;
	}
	try {
		const loaded = await readFiles(files);
		if (!loaded) {
			toast(t('error.noLayers'), true);
			return;
		}
		autoThickness = undefined;
		syncControls();
		useBoard(loaded);
	}
	catch (error) {
		toast(t('error.failed', String((error as Error).message ?? error)), true);
	}
}

function loadDemo(): void {
	autoThickness = undefined;
	useBoard({ name: t('source.demoName'), sources: demoGerbers() });
}

async function exportAs(format: ExportFormat): Promise<void> {
	if ((!result && !jig) || !board) {
		return;
	}
	const base = `${board.name.replace(/[\\/:*?"<>|\s]+/g, '_')}_${params.side}`;
	let fileName: string;
	let data: ArrayBuffer;
	let mime: string;
	if (format === 'dxf' || format === 'svg') {
		const sheet = cutSheet(result!.model);
		fileName = `${base}_laser.${format}`;
		data = new TextEncoder().encode(format === 'dxf' ? toDxf(sheet) : toSvg(sheet)).buffer as ArrayBuffer;
		mime = format === 'dxf' ? 'application/dxf' : 'image/svg+xml';
	}
	else if (format === 'step') {
		fileName = jig ? `${base}_jig.step` : `${base}_stencil_${fmt(params.thickness)}mm.step`;
		data = new TextEncoder().encode(toStep(jig ? jig.model.regions : result!.model.regions, fileName)).buffer as ArrayBuffer;
		mime = 'model/step';
	}
	else {
		const mesh = jig ? jig.mesh : result!.mesh;
		fileName = jig ? `${base}_jig.${format}` : `${base}_stencil_${fmt(params.thickness)}mm.${format}`;
		data = format === 'stl' ? toStl(mesh, fileName) : await to3mf(mesh, fileName);
		mime = format === 'stl' ? 'model/stl' : 'model/3mf';
	}
	await saveFile(data, fileName, mime);
	toast(t('export.done', fileName));
}

function bindStage(): void {
	$('#view-mode').addEventListener('click', (e) => {
		const value = (e.target as HTMLElement).closest('button')?.dataset.value as ViewMode | undefined;
		if (value && value !== viewMode) {
			viewMode = value;
			syncControls();
			renderScene(false);
		}
	});
	$('#view-reset').addEventListener('click', () => viewer?.resetCamera());
	$('#view-top').addEventListener('click', () => {
		if (viewMode !== 'assembled') {
			viewMode = 'assembled';
			syncControls();
			renderScene(false);
		}
		viewer?.setAngles(-Math.PI / 2, Math.PI / 2 - 0.001);
	});
	$('#view-issues').addEventListener('click', (e) => {
		if (viewer) {
			viewer.showMarkers = !viewer.showMarkers;
			(e.currentTarget as HTMLElement).classList.toggle('on', viewer.showMarkers);
			viewer.invalidate();
		}
	});

	const drop = $('#drop');
	let depth = 0;
	window.addEventListener('dragenter', (e) => {
		e.preventDefault();
		depth++;
		drop.classList.add('over');
	});
	window.addEventListener('dragleave', () => {
		if (--depth <= 0) {
			depth = 0;
			drop.classList.remove('over');
		}
	});
	window.addEventListener('dragover', e => e.preventDefault());
	window.addEventListener('drop', (e) => {
		e.preventDefault();
		depth = 0;
		drop.classList.remove('over');
		void loadFiles(Array.from(e.dataTransfer?.files ?? []));
	});

	const input = $<HTMLInputElement>('#file-input');
	$('#load-file').addEventListener('click', () => input.click());
	input.addEventListener('change', () => {
		void loadFiles(Array.from(input.files ?? []));
		input.value = '';
	});
	$('#load-demo').addEventListener('click', loadDemo);
	$('#load-eda').addEventListener('click', () => void loadFromEda());
	for (const button of Array.from(document.querySelectorAll<HTMLElement>('[data-export]'))) {
		button.addEventListener('click', () => void exportAs(button.dataset.export as ExportFormat));
	}
	bindCutView();
	bindPadPanel();
	$('#lang').addEventListener('click', () => applyLang(getLang() === 'zh' ? 'en' : 'zh'));
}

function applyLang(lang: Lang): void {
	setLang(lang);
	$('#lang').textContent = lang === 'zh' ? 'EN' : '中文';
	syncControls();
	if (board) {
		refresh(true);
	}
	else {
		renderChecks();
		$('#source-name').textContent = t('source.none');
	}
}

async function main(): Promise<void> {
	const query = new URLSearchParams(location.search);
	const lang = query.get('lang');
	applyLang(lang === 'en' || lang === 'zh' ? lang : await hostLanguage());

	try {
		viewer = new Viewer($<HTMLCanvasElement>('#gl'), $<HTMLCanvasElement>('#overlay'));
	}
	catch {
		toast(t('error.webgl'), true);
	}
	bindControls();
	bindStage();
	syncControls();

	// 链接里可以带参数，方便分享某个状态：?nozzle=0.2&frame=corners&side=bottom&view=assembled
	const nozzle = Number(query.get('nozzle'));
	if (nozzle > 0) {
		params = applyNozzle(params, nozzle);
	}
	const frame = query.get('frame');
	if (frame === 'full' || frame === 'corners' || frame === 'none') {
		params = { ...params, frameMode: frame };
	}
	const side = query.get('side');
	if (side === 'top' || side === 'bottom') {
		params = { ...params, side };
	}
	const method = query.get('method');
	if (method === 'print' || method === 'laser' || method === 'jig') {
		params = { ...params, method };
	}
	if (query.get('view') === 'assembled') {
		viewMode = 'assembled';
	}
	params = normalize(params);
	syncControls();
	if (inEda) {
		// 入口没拿到视口大小时开的是默认窗口，这里挪到右边，新窗口会重新加载
		if (window.innerWidth > DOCK_MAX && await dockWindow(t('title'))) {
			return;
		}
		$('#load-eda').hidden = false;
		$('#load-demo').hidden = true;
		await loadFromEda();
	}
	else {
		// 单独打开网页时先放个示例，不至于一片空白
		loadDemo();
	}
	// 截图脚本用
	(window as unknown as Record<string, unknown>).__stencil = { viewer: () => viewer };
}

void main();
