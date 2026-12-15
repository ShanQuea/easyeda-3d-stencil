import { describe, expect, it } from 'vitest';
import {
	analyze,
	applyNozzle,
	applyPadEdits,
	area,
	bounds,
	buildMesh,
	buildStencil,
	chainLoops,
	cutSheet,
	DEFAULT_PARAMS,
	detectLayer,
	difference,
	evaluateExpression,
	extractOutline,
	flattenImage,
	generateJig,
	generateStencil,
	inspectMesh,
	intersection,
	JIG,
	loadBoard,
	mergeFineRows,
	NOZZLE_PRESETS,
	nozzlePreset,
	offset,
	parseGerber,
	pathArea,
	pickLayers,
	pickPad,
	rect,
	setPadEdit,
	setPadEdits,
	splitPads,
	to3mf,
	toDxf,
	toStep,
	toStl,
	toSvg,
} from '../src/core';
import { DEMO_BOARD, demoGerbers } from '../src/core/demo';

const HEAD = '%FSLAX45Y45*%%MOMM*%%LPD*%';

function areaOf(gerber: string): number {
	return area(flattenImage(parseGerber(gerber)));
}

describe('gerber parser', () => {
	it('flashes standard apertures', () => {
		expect(areaOf(`${HEAD}%ADD10R,2X1*%D10*X0Y0D03*M02*`)).toBeCloseTo(2, 3);
		expect(areaOf(`${HEAD}%ADD10C,2*%D10*X100000Y0D03*M02*`)).toBeCloseTo(Math.PI, 1);
		// 长圆 = 矩形 + 两个半圆
		expect(areaOf(`${HEAD}%ADD10O,3X1*%D10*X0Y0D03*M02*`)).toBeCloseTo(2 + Math.PI / 4, 1);
		// 带孔的圆
		expect(areaOf(`${HEAD}%ADD10C,2X1*%D10*X0Y0D03*M02*`)).toBeCloseTo(Math.PI * 0.75, 1);
	});

	it('handles inch units and trailing-zero omission', () => {
		expect(areaOf('%FSLAX24Y24*%%MOIN*%%ADD10R,0.1X0.1*%D10*X10000Y10000D03*M02*')).toBeCloseTo(2.54 * 2.54, 2);
		const image = parseGerber('%FSTAX23Y23*%%MOMM*%%ADD10R,1X1*%D10*X15Y2D03*M02*');
		const box = bounds(flattenImage(image))!;
		expect((box.minX + box.maxX) / 2).toBe(15000);
		expect((box.minY + box.maxY) / 2).toBe(20000);
	});

	it('evaluates macro expressions', () => {
		const vars = new Map([[1, 2], [2, 3]]);
		expect(evaluateExpression('$1x$2+1', vars)).toBe(7);
		expect(evaluateExpression('($1+$2)/2-0.5', vars)).toBe(2);
		expect(evaluateExpression('0-$1', vars)).toBe(-2);
		expect(evaluateExpression('-$2x2', vars)).toBe(-6);
	});

	it('builds aperture macros with exposure off', () => {
		// 2x2 方块中间挖掉直径 1 的圆
		const macro = '%AMDONUT*21,1,$1,$1,0,0,0*1,0,$2,0,0*%';
		expect(areaOf(`${HEAD}${macro}%ADD10DONUT,2X1*%D10*X0Y0D03*M02*`)).toBeCloseTo(4 - Math.PI / 4, 1);
		// 旋转 45° 的矩形面积不变，包围盒变大
		const rotated = parseGerber(`${HEAD}%AMROT*21,1,2,1,0,0,45*%%ADD10ROT*%D10*X0Y0D03*M02*`);
		expect(area(flattenImage(rotated))).toBeCloseTo(2, 2);
		expect(bounds(flattenImage(rotated))!.maxX).toBeGreaterThan(1050);
	});

	it('draws strokes, arcs and regions', () => {
		// 线宽 1、长 10 的线 = 10 + 圆头
		expect(areaOf(`${HEAD}%ADD10C,1*%D10*X0Y0D02*X1000000Y0D01*M02*`)).toBeCloseTo(10 + Math.PI / 4, 1);
		// 区域：半径 5 的整圆
		expect(areaOf(`${HEAD}G75*G36*X500000Y0D02*G03X500000Y0I-500000J0D01*G37*M02*`)).toBeCloseTo(Math.PI * 25, 0);
		// 单象限模式的四分之一圆扇形
		const quarter = `${HEAD}G74*G36*X0Y0D02*G01X500000Y0D01*G03X0Y500000I500000J0D01*G01X0Y0D01*G37*M02*`;
		expect(areaOf(quarter)).toBeCloseTo((Math.PI * 25) / 4, 0);
	});

	it('applies clear polarity and step-repeat', () => {
		expect(areaOf(`${HEAD}%ADD10R,4X4*%%ADD11R,2X2*%D10*X0Y0D03*%LPC*%D11*X0Y0D03*M02*`)).toBeCloseTo(12, 3);
		expect(areaOf(`${HEAD}%ADD10R,1X1*%%SRX3Y2I2J2*%D10*X0Y0D03*%SR*%M02*`)).toBeCloseTo(6, 3);
	});

	it('reuses the previous operation when the D code is omitted', () => {
		const image = parseGerber(`${HEAD}%ADD10C,0.2*%D10*X0Y0D02*X100000Y0D01*X100000Y100000*X0Y100000*X0Y0*M02*`);
		expect(image.tracks).toHaveLength(1);
		expect(image.tracks[0].points).toHaveLength(5);
	});
});

describe('board outline', () => {
	it('chains unordered segments into a loop', () => {
		const loops = chainLoops([
			[{ X: 0, Y: 0 }, { X: 1000, Y: 0 }],
			[{ X: 1000, Y: 1000 }, { X: 1000, Y: 1 }],
			[{ X: 1000, Y: 1000 }, { X: 0, Y: 1000 }],
			[{ X: 0, Y: 0 }, { X: 0, Y: 1000 }],
		], 2);
		expect(loops).toHaveLength(1);
		expect(Math.abs(area(loops))).toBeCloseTo(1, 2);
	});

	it('recovers the centreline of the demo outline', () => {
		const outline = extractOutline(parseGerber(demoGerbers().outline!));
		expect(outline.method).toBe('chained');
		const { width, height, cornerRadius: r } = DEMO_BOARD;
		expect(area(outline.board)).toBeCloseTo(width * height - (4 - Math.PI) * r * r, 0);
	});

	it('treats nested loops as cutouts and falls back gracefully', () => {
		const square = (s: number): string => `X-${s}Y-${s}D02*X${s}Y-${s}D01*X${s}Y${s}D01*X-${s}Y${s}D01*X-${s}Y-${s}D01*`;
		const nested = extractOutline(parseGerber(`${HEAD}%ADD10C,0.1*%D10*${square(1000000)}${square(200000)}M02*`));
		expect(area(nested.board)).toBeCloseTo(400, 1);
		expect(nested.cutouts).toHaveLength(1);

		// 标准版转过来的板框会有 0.02mm 的缝，里面的圆孔先成环也不能把外框挤掉
		const gap = extractOutline(parseGerber(`${HEAD}%ADD10C,0.25*%D10*X0Y0D02*X2000000Y0D01*X2000000Y0D02*X2000000Y1000000D01*`
			+ `X2000000Y1000000D02*X2000Y1000000D01*X0Y1000000D02*X0Y0D01*G75*X300000Y500000D02*G03X300000Y500000I50000J0D01*M02*`));
		expect(gap.method).toBe('chained');
		expect(area(gap.board)).toBeCloseTo(200, 0);
		expect(gap.cutouts).toHaveLength(1);

		// 缺一条边：串不成环，退回包围盒
		const open = extractOutline(parseGerber(`${HEAD}%ADD10C,0.1*%D10*X0Y0D02*X1000000Y0D01*X1000000Y500000D01*X0Y500000D01*M02*`));
		expect(open.method).toBe('bbox');
		expect(area(open.board)).toBeCloseTo(50, 1);

		// 完全没有板框：用锡膏层的范围兜底
		const none = extractOutline(parseGerber(''), [rect(0, 0, 10000, 10000)]);
		expect(none.method).toBe('bbox');
		expect(area(none.board)).toBeCloseTo(14 * 14, 1);
	});

	it('detects layers by file name', () => {
		expect(detectLayer('Gerber_TopPasteMaskLayer.GTP')).toBe('topPaste');
		expect(detectLayer('Gerber_BottomPasteMaskLayer.GBP')).toBe('bottomPaste');
		expect(detectLayer('Gerber_BoardOutlineLayer.GKO')).toBe('outline');
		expect(detectLayer('board-F_Paste.gbr')).toBe('topPaste');
		expect(detectLayer('board-B_Paste.gbr')).toBe('bottomPaste');
		expect(detectLayer('board-Edge_Cuts.gbr')).toBe('outline');
		expect(detectLayer('Gerber_TopSolderMaskLayer.GTS')).toBeUndefined();
		expect(detectLayer('Gerber_TopLayer.GTL')).toBeUndefined();
		const picked = pickLayers(['a/x.GTL', 'a/x.GTP', 'a/x.GKO', 'a/x.GM1', 'a/x.GBP']);
		expect(picked).toEqual({ topPaste: 'a/x.GTP', bottomPaste: 'a/x.GBP', outline: 'a/x.GKO' });
	});
});

describe('mesher', () => {
	it('produces a watertight box', () => {
		const mesh = buildMesh([{ paths: [rect(0, 0, 10000, 20000)], height: 2 }]);
		const report = inspectMesh(mesh);
		expect(report.badEdges).toBe(0);
		expect(report.volume).toBeCloseTo(400, 3);
	});

	it('handles stepped regions that share and partially share edges', () => {
		const mesh = buildMesh([
			{ paths: [rect(0, 0, 10000, 10000)], height: 1 },
			// 紧贴右侧、只占一半高度的台阶，共享边上有 T 形接点
			{ paths: [rect(7500, 2500, 5000, 5000)], height: 3 },
		]);
		const report = inspectMesh(mesh);
		expect(report.badEdges).toBe(0);
		expect(report.volume).toBeCloseTo(100 + 75, 3);
	});
});

describe('stencil end to end', () => {
	const data = loadBoard(demoGerbers());

	it('loads the demo board', () => {
		expect(data.outlineMethod).toBe('chained');
		expect(data.warnings).toEqual([]);
		expect(data.paste.top.length).toBeGreaterThan(100);
		expect(data.paste.bottom.length).toBeGreaterThan(10);
	});

	for (const frameMode of ['full', 'corners', 'none'] as const) {
		for (const side of ['top', 'bottom'] as const) {
			it(`generates a manifold ${side} stencil (${frameMode})`, () => {
				const params = { ...DEFAULT_PARAMS, side, frameMode };
				const { model, mesh, analysis } = generateStencil(data, params);
				const report = inspectMesh(mesh);
				expect(report.badEdges).toBe(0);
				expect(report.triangleCount).toBeGreaterThan(500);

				// 体积 = 各区域面积 × 高度
				const expected = model.regions.reduce((sum, r) => sum + area(r.paths) * r.height, 0);
				expect(report.volume / expected).toBeCloseTo(1, 3);

				expect(model.mirrored).toBe(side === 'top');
				expect(analysis.apertureCount).toBe(data.paste[side].length);
				expect(model.frame.length > 0).toBe(frameMode !== 'none');
				expect(analysis.height).toBeCloseTo(frameMode === 'none' ? 0.2 : 1.6, 6);
			});
		}
	}

	it('mirrors the top side only', () => {
		// 演示板的 Type-C 在右下，顶层钢网镜像后应该跑到左边
		const top = generateStencil(data, { ...DEFAULT_PARAMS, side: 'top' }).model;
		const noFrame = generateStencil(data, { ...DEFAULT_PARAMS, side: 'top', frameMode: 'none' }).model;
		expect(area(top.apertures)).toBeCloseTo(area(noFrame.apertures), 6);
		const sourceBox = bounds(data.paste.top)!;
		const modelBox = bounds(top.apertures)!;
		// 镜像后包围盒宽度不变
		expect(modelBox.maxX - modelBox.minX).toBe(sourceBox.maxX - sourceBox.minX);
		const sourceLeftGap = sourceBox.minX - bounds(data.board)!.minX;
		const modelRightGap = bounds(top.board)!.maxX - modelBox.maxX;
		expect(modelRightGap).toBe(sourceLeftGap);
	});

	it('flags fine-pitch parts for a 0.4 nozzle but not a 0.2 nozzle', () => {
		const coarse = generateStencil(data, { ...DEFAULT_PARAMS, nozzle: 0.4 });
		expect(coarse.analysis.narrowApertures).toBeGreaterThan(10);
		const fine = generateStencil(data, { ...DEFAULT_PARAMS, nozzle: 0.2 });
		expect(fine.analysis.narrowApertures).toBe(0);
		const again = analyze(fine.model, { ...DEFAULT_PARAMS, nozzle: 0.2 });
		expect(again.issues).toHaveLength(again.narrowApertures + again.thinWebs);
	});

	it('compensation changes aperture area', () => {
		const base = generateStencil(data, DEFAULT_PARAMS).analysis.apertureArea;
		const shrunk = generateStencil(data, { ...DEFAULT_PARAMS, compensation: -0.05 }).analysis.apertureArea;
		const grown = generateStencil(data, { ...DEFAULT_PARAMS, compensation: 0.05 }).analysis.apertureArea;
		expect(shrunk).toBeLessThan(base);
		expect(grown).toBeGreaterThan(base);
	});

	it('exports STL and 3MF', async () => {
		const { mesh } = generateStencil(data, DEFAULT_PARAMS);
		const stl = toStl(mesh);
		const count = mesh.triangles.length / 3;
		expect(stl.byteLength).toBe(84 + count * 50);
		expect(new DataView(stl).getUint32(80, true)).toBe(count);

		const zip = new Uint8Array(await to3mf(mesh));
		expect(String.fromCharCode(zip[0], zip[1])).toBe('PK');
		expect(zip.byteLength).toBeGreaterThan(1000);
	});

	for (const side of ['top', 'bottom'] as const) {
		for (const secondSide of [false, true]) {
			it(`builds a manifold jig for a fab stencil (${side}${secondSide ? ', second side' : ''})`, () => {
				const params = { ...DEFAULT_PARAMS, method: 'jig' as const, side, secondSide };
				const { model, mesh } = generateJig(data, params);
				const report = inspectMesh(mesh);
				expect(report.badEdges).toBe(0);
				const expected = model.regions.reduce((sum, r) => sum + area(r.paths) * r.height, 0);
				expect(report.volume / expected).toBeCloseTo(1, 3);

				// 自动尺寸：板子每边留 25mm 再取整
				expect(model.sheetSize.auto).toBe(true);
				expect(model.fits).toBe(true);
				// 板面比台面高 0.05，钢网槽固定深度
				expect(model.top).toBeCloseTo(model.floor + params.boardThickness - JIG.proud, 6);
				expect(model.height).toBeCloseTo(model.top + JIG.lip, 6);
				// 开孔都落在板子里
				expect(area(difference(model.apertures, model.board))).toBeCloseTo(0, 3);
			});
		}
	}

	it('places the sheet pocket from measured margins and flags a sheet that is too small', () => {
		const base = { ...DEFAULT_PARAMS, method: 'jig' as const, sheetWidth: 100, sheetHeight: 80 };
		const centred = generateJig(data, base).model;
		// 居中时左右边距一样
		const sheetBox = bounds(centred.sheet)!;
		const pattern = bounds(centred.apertures)!;
		expect(centred.margins.left).toBeCloseTo((pattern.maxX - pattern.minX) / -2000 + 50, 2);
		expect(sheetBox.maxX - pattern.maxX).toBeCloseTo(pattern.minX - sheetBox.minX, -1);

		// 实测边距填多少，算回来就是多少
		const measured = generateJig(data, { ...base, sheetAlign: 'measure', sheetLeft: 12.5, sheetBottom: 20 }).model;
		expect(measured.margins.left).toBeCloseTo(12.5, 2);
		expect(measured.margins.bottom).toBeCloseTo(20, 2);

		expect(generateJig(data, { ...base, sheetWidth: 40, sheetHeight: 30 }).model.fits).toBe(false);
	});

	it('exports laser-cut SVG and DXF without nozzle tweaks', () => {
		const params = { ...DEFAULT_PARAMS, method: 'laser' as const, nozzle: 0.4, mergeRows: true, compensation: 0.05 };
		const { model, analysis } = generateStencil(data, params);
		expect(analysis.issues).toEqual([]);
		const sheet = cutSheet(model);
		// 激光没有喷嘴限制，开孔一个不少
		expect(sheet.apertures.length).toBe(data.paste.top.length);
		expect(area(sheet.apertures)).toBeCloseTo(area(data.paste.top), 0);

		const svg = toSvg(sheet);
		expect(svg).toMatch(/<svg[^>]+width="[\d.]+mm"/);
		expect(svg).toContain('stroke="#ff0000"');
		expect(svg).not.toMatch(/NaN|[ML ]-\d/);

		const dxf = toDxf(sheet);
		expect(dxf.match(/^POLYLINE$/gm)).toHaveLength(sheet.outline.length + sheet.apertures.length);
		expect(dxf.trim().endsWith('EOF')).toBe(true);
	});
});

describe('pitch limit', () => {
	it('treats a pitch equal to the nozzle limit the same on every side', () => {
		// 0.25 喷嘴极限脚距 0.5，脚距故意比 0.5 多或少 1µm，都不该报
		const row = (dx: number) => Array.from({ length: 8 }, (_, i) => rect(i * (500 + dx), 0, 300, 1500));
		const across = mergeFineRows([...row(-1)], 0.5, 0.19, 0.6, false).strips.length;
		const along = mergeFineRows([...row(1)], 0.5, 0.19, 0.6, false).strips.length;
		expect(across).toBe(0);
		expect(along).toBe(0);
		expect(mergeFineRows(row(-50), 0.5, 0.19, 0.6, false).strips).toHaveLength(1);
	});
});

describe('web keeping', () => {
	// 两个 0.3×1 的焊盘，中间只隔 0.15
	const pads = [rect(-225, 0, 300, 1000), rect(225, 0, 300, 1000)];
	const boardOutline = [rect(0, 0, 10000, 10000)];
	const base = { ...DEFAULT_PARAMS, side: 'bottom' as const, frameMode: 'none' as const, nozzle: 0.2 };

	it('trims both neighbours so the web reaches one line width', () => {
		const model = buildStencil(boardOutline, pads, { ...base, keepWebs: true });
		expect(model.webFix.count).toBe(2);
		expect(model.webFix.maxShrink).toBeCloseTo(0.025, 2);
		const [left, right] = model.apertures.map(p => bounds([p])!).sort((a, b) => a.minX - b.minX);
		expect((right.minX - left.maxX) / 1000).toBeCloseTo(0.2, 2);
		// 外侧的边不动
		expect(left.minX).toBe(-375);
		expect(right.maxX).toBe(375);
		expect(inspectMesh(buildMesh(model.regions)).badEdges).toBe(0);
	});

	it('trims a row the same way whichever way it faces', () => {
		// 0.5 脚距的一排圆角焊盘，横竖各一排，结果应该转 90° 完全一样
		const row = Array.from({ length: 11 }, (_, i) => offset([rect((i - 5) * 500, 0, 238, 1538)], 0.05, 'round')[0]);
		const turned = row.map(path => path.map(p => ({ X: p.Y, Y: p.X })).reverse());
		const trimmed = (paste: typeof row) => buildStencil(boardOutline, paste, { ...base, nozzle: 0.25, keepWebs: true }).apertures;
		const widths = (paths: typeof row, axis: 'x' | 'y') => paths.map(p => bounds([p])!)
			.map(b => axis === 'x' ? b.maxX - b.minX : b.maxY - b.minY)
			.sort((a, b) => a - b);
		const across = trimmed(row);
		// 圆弧离散的起点不同，横竖会差几个 µm，不影响打印
		const flipped = widths(trimmed(turned), 'y');
		widths(across, 'x').forEach((w, i) => expect(Math.abs(w - flipped[i])).toBeLessThan(10));
		// 相邻两个孔各往外扩 0.12 不相交，说明筋至少 0.24，两头的圆角也不例外
		const sorted = across.map(p => ({ p, x: bounds([p])!.minX })).sort((a, b) => a.x - b.x).map(e => e.p);
		for (let i = 1; i < sorted.length; i++) {
			expect(intersection(offset([sorted[i - 1]], 0.12, 'round'), offset([sorted[i]], 0.12, 'round'))).toEqual([]);
		}
	});

	it('does not trim apertures that would end up clogged', () => {
		// 0.4 喷嘴下 0.3 宽的孔已经在极限了，再削就没了
		const model = buildStencil(boardOutline, pads, { ...base, nozzle: 0.4, keepWebs: true });
		expect(model.webFix.count).toBe(0);
		expect(area(model.apertures)).toBeCloseTo(0.6, 3);
	});

	it('ignores the notch inside a single pad', () => {
		// 1×1 的焊盘中间开一条 0.15 宽的缺口，像嘉立创的防立碑开窗
		const notched = difference([rect(0, 0, 1000, 1000)], [rect(0, 300, 150, 600)]);
		const model = buildStencil(boardOutline, notched, { ...base, keepWebs: true });
		expect(model.webFix.count).toBe(0);
		expect(area(model.apertures)).toBeCloseTo(area(notched), 3);
	});

	it('leaves things alone when off or when the web is already wide enough', () => {
		const off = buildStencil(boardOutline, pads, { ...base, keepWebs: false });
		expect(off.webFix.count).toBe(0);
		expect(area(off.apertures)).toBeCloseTo(0.6, 3);
		const wide = buildStencil(boardOutline, [rect(-400, 0, 300, 1000), rect(400, 0, 300, 1000)], { ...base, keepWebs: true });
		expect(wide.webFix.count).toBe(0);
	});
});

describe('nozzle presets', () => {
	it('swaps the nozzle-dependent defaults only', () => {
		const fine = applyNozzle({ ...DEFAULT_PARAMS, boardThickness: 1.0, frameMode: 'corners' }, 0.2);
		expect(fine).toMatchObject({ nozzle: 0.2, thickness: 0.12, clearance: 0.1, boardThickness: 1.0, frameMode: 'corners' });
		expect(applyNozzle(fine, 0.4)).toMatchObject({ thickness: DEFAULT_PARAMS.thickness, compensation: DEFAULT_PARAMS.compensation, clearance: DEFAULT_PARAMS.clearance });
		// 表外的喷嘴不再取最近一档，按相邻两档插值
		expect(nozzlePreset(0.3)).toMatchObject({ nozzle: 0.3, thickness: 0.16, minPitch: 0.55 });
		expect(applyNozzle(DEFAULT_PARAMS, 0.5)).toMatchObject({ nozzle: 0.5, thickness: 0.22 });
		// 换喷嘴关掉合并成条，同一个喷嘴恢复推荐值时保留
		const merged = { ...DEFAULT_PARAMS, mergeRows: true };
		expect(applyNozzle(merged, 0.2).mergeRows).toBe(false);
		expect(applyNozzle(merged, 0.4).mergeRows).toBe(true);
		expect(nozzlePreset(0.8).minPitch).toBeGreaterThan(nozzlePreset(0.6).minPitch);
	});

	it('every preset yields a printable manifold mesh', () => {
		const data = loadBoard(demoGerbers());
		for (const preset of NOZZLE_PRESETS) {
			const { mesh, analysis } = generateStencil(data, applyNozzle(DEFAULT_PARAMS, preset.nozzle));
			expect(inspectMesh(mesh).badEdges).toBe(0);
			expect(analysis.minOpening).toBeCloseTo(preset.nozzle * 0.75, 6);
		}
	});
});

describe('fine-pitch strips', () => {
	// 一排 8 个 0.27×1.3 的脚，0.5 间距，像 LQFP 的一边；再放一个 0603
	const row = Array.from({ length: 8 }, (_, i) => rect(i * 500, 0, 270, 1300));
	const chip = rect(10000, 0, 800, 900);
	const boardOutline = [rect(2000, 0, 20000, 10000)];
	const base = { ...DEFAULT_PARAMS, side: 'bottom' as const, frameMode: 'none' as const, nozzle: 0.4 };

	it('finds the row but leaves it alone when the option is off', () => {
		const model = buildStencil(boardOutline, [...row, chip], base);
		expect(model.strips).toHaveLength(1);
		expect(model.strips[0]).toMatchObject({ pads: 8 });
		expect(model.strips[0].pitch).toBeCloseTo(0.5, 3);
		expect(islandsCount(model.apertures)).toBe(9);
	});

	it('merges the row into one slot holding the chosen share of paste', () => {
		const model = buildStencil(boardOutline, [...row, chip], { ...base, mergeRows: true, keepWebs: false, stripPaste: 0.6 });
		expect(islandsCount(model.apertures)).toBe(2);
		const padArea = 8 * 0.27 * 1.3;
		expect(area(model.apertures) - 0.8 * 0.9).toBeCloseTo(padArea * 0.6, 2);
		const analysis = analyze(model, base);
		expect(analysis.narrowApertures).toBe(0);
		expect(inspectMesh(buildMesh(model.regions)).badEdges).toBe(0);
	});

	it('works for rotated parts and ignores pitches the nozzle can print', () => {
		const angle = Math.PI / 6;
		const rotated = row.map(path => path.map(p => ({ X: Math.round(p.X * Math.cos(angle) - p.Y * Math.sin(angle)), Y: Math.round(p.X * Math.sin(angle) + p.Y * Math.cos(angle)) })));
		expect(mergeFineRows(rotated, 0.65, 0.3, 0.6, true).strips).toHaveLength(1);
		const wide = Array.from({ length: 8 }, (_, i) => rect(i * 800, 0, 400, 1300));
		expect(mergeFineRows(wide, 0.65, 0.3, 0.6, true).strips).toHaveLength(0);
	});
});

function islandsCount(paths: ReturnType<typeof rect>[]): number {
	return paths.filter(p => pathArea(p) > 0).length;
}

describe('manual pad edits', () => {
	const data = loadBoard(demoGerbers());
	const pads = splitPads(data.paste.top);

	it('anchors every pad inside itself', () => {
		expect(pads.length).toBe(data.paste.top.length);
		for (const [i, pad] of pads.entries()) {
			expect(pickPad(pads, pad.anchor.x, pad.anchor.y)).toBe(i);
		}
		// L 形焊盘重心在外面，锚点也要落在里面
		const l = [[{ X: 0, Y: 0 }, { X: 3000, Y: 0 }, { X: 3000, Y: 500 }, { X: 500, Y: 500 }, { X: 500, Y: 3000 }, { X: 0, Y: 3000 }]];
		const [pad] = splitPads(l);
		expect(pickPad([pad], pad.anchor.x, pad.anchor.y)).toBe(0);
	});

	it('picks the nearest pad within reach', () => {
		const two = splitPads([rect(0, 0, 1000, 1000), rect(5000, 0, 1000, 1000)]);
		const left = pickPad(two, 0, 0);
		const right = pickPad(two, 5000, 0);
		expect(left).not.toBe(right);
		expect(pickPad(two, 800, 0)).toBe(-1);
		expect(pickPad(two, 800, 0, 400)).toBe(left);
		expect(pickPad(two, 4300, 0, 400)).toBe(right);
		expect(pickPad(two, 2500, 0, 400)).toBe(-1);
	});

	it('removes or shrinks one aperture and survives other parameter changes', () => {
		const base = generateStencil(data, DEFAULT_PARAMS);
		let edits = setPadEdit([], pads, 0, 0);
		const off = generateStencil(data, DEFAULT_PARAMS, edits);
		expect(off.analysis.apertureCount).toBe(base.analysis.apertureCount - 1);
		expect(off.edited).toEqual({ off: 1, scaled: 0 });

		edits = setPadEdit(edits, pads, 0, 0.5);
		expect(edits).toHaveLength(1);
		const half = applyPadEdits(data.paste.top, edits);
		expect(half.scaled).toBe(1);
		const padArea = area(pads[0].paths);
		expect(area(data.paste.top) - area(half.paste)).toBeCloseTo(padArea * 0.75, 3);

		for (const params of [{ ...DEFAULT_PARAMS, nozzle: 0.2, compensation: -0.03 }, { ...DEFAULT_PARAMS, method: 'laser' as const }]) {
			const again = generateStencil(data, params, edits);
			expect(again.edited).toEqual({ off: 0, scaled: 1 });
			expect(inspectMesh(again.mesh).badEdges).toBe(0);
		}

		expect(setPadEdit(edits, pads, 0, 1)).toEqual([]);

		// 批量：一次改多个，同一个孔重复给也只留一条
		const many = setPadEdits(edits, pads, [0, 1, 2, 2], 0);
		expect(many).toHaveLength(3);
		expect(applyPadEdits(data.paste.top, many).off).toBe(3);
		expect(setPadEdits(many, pads, [0, 1, 2], 1)).toEqual([]);
		// 锚点落空的改动不生效
		expect(applyPadEdits(data.paste.top, [{ x: 10 ** 9, y: 0, scale: 0 }]).off).toBe(0);
	});
});

describe('step export', () => {
	// 每条边正好被两个面用到、方向相反，壳才是闭合的
	function check(text: string): { solids: number; faces: number } {
		const uses = new Map<string, string[]>();
		for (const [, edge, sense] of text.matchAll(/ORIENTED_EDGE\('',\*,\*,#(\d+),\.(T|F)\.\)/g)) {
			uses.set(edge, [...(uses.get(edge) ?? []), sense]);
		}
		const curves = [...text.matchAll(/^#(\d+)=EDGE_CURVE/gm)].map(m => m[1]);
		expect(uses.size).toBe(curves.length);
		for (const id of curves) {
			expect(uses.get(id)?.sort()).toEqual(['F', 'T']);
		}
		expect(text).toMatch(/^ISO-10303-21;/);
		expect(text.trimEnd()).toMatch(/END-ISO-10303-21;$/);
		return { solids: (text.match(/MANIFOLD_SOLID_BREP/g) ?? []).length, faces: (text.match(/ADVANCED_FACE/g) ?? []).length };
	}

	it('writes a closed prism with a hole', () => {
		const plate = difference([rect(0, 0, 10000, 6000)], [rect(0, 0, 2000, 2000)]);
		const { solids, faces } = check(toStep([{ paths: plate, height: 0.2 }], '测试 \'板\''));
		expect(solids).toBe(1);
		// 顶、底 + 外圈 4 个侧面 + 孔 4 个侧面
		expect(faces).toBe(10);
	});

	it('exports every body of the demo stencil and jig', () => {
		const data = loadBoard(demoGerbers());
		const { model } = generateStencil(data, DEFAULT_PARAMS);
		const stencil = check(toStep(model.regions));
		expect(stencil.solids).toBeGreaterThanOrEqual(2);
		const jig = check(toStep(generateJig(data, { ...DEFAULT_PARAMS, method: 'jig' }).model.regions));
		expect(jig.solids).toBeGreaterThanOrEqual(3);
	});
});
