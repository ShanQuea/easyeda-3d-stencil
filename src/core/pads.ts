// 手动改单个孔：不开，或者按比例缩小。
// 改动记在 Gerber 原坐标（µm）里的一个点上，落在哪个焊盘里就改哪个焊盘。
// 原始锡膏层不随参数变，所以调别的参数、重新生成都不会对错孔
import type { Island, Path, Paths } from './geom';
import { islands, pathArea, pointInPaths } from './geom';

export interface PadEdit {
	x: number;
	y: number;
	// 0 = 不开孔；1 = 原样；中间按比例缩（线性尺寸）
	scale: number;
}

export const PAD_SCALE = { min: 0.3, max: 1, step: 0.05 };

export interface Pad {
	paths: Paths;
	// 焊盘里面的一个点，拿来当改动的锚点
	anchor: { x: number; y: number };
	center: { x: number; y: number };
}

function centroid(path: Path): { x: number; y: number } {
	let a = 0;
	let cx = 0;
	let cy = 0;
	for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
		const f = path[j].X * path[i].Y - path[i].X * path[j].Y;
		a += f;
		cx += (path[j].X + path[i].X) * f;
		cy += (path[j].Y + path[i].Y) * f;
	}
	if (a === 0) {
		return { x: path[0]?.X ?? 0, y: path[0]?.Y ?? 0 };
	}
	return { x: cx / (3 * a), y: cy / (3 * a) };
}

function islandPaths(island: Island): Paths {
	return [island.outer, ...island.holes];
}

function inside(pad: Paths, x: number, y: number): boolean {
	return pointInPaths(x, y, pad);
}

export function splitPads(paste: Paths): Pad[] {
	return islands(paste).map((island) => {
		const paths = islandPaths(island);
		const center = centroid(island.outer);
		let anchor = { x: Math.round(center.x), y: Math.round(center.y) };
		// L 形、环形的焊盘重心可能不在里面，找条边的中点往里挪一点
		if (!inside(paths, anchor.x, anchor.y)) {
			anchor = interiorPoint(paths) ?? anchor;
		}
		return { paths, anchor, center };
	});
}

function interiorPoint(paths: Paths): { x: number; y: number } | undefined {
	const outer = paths[0];
	for (let i = 0; i < outer.length; i++) {
		const a = outer[i];
		const b = outer[(i + 1) % outer.length];
		const len = Math.hypot(b.X - a.X, b.Y - a.Y);
		if (len < 4) {
			continue;
		}
		const mx = (a.X + b.X) / 2;
		const my = (a.Y + b.Y) / 2;
		for (const step of [5, 20, 50, 200]) {
			for (const sign of [1, -1]) {
				const x = Math.round(mx - ((b.Y - a.Y) / len) * step * sign);
				const y = Math.round(my + ((b.X - a.X) / len) * step * sign);
				if (inside(paths, x, y)) {
					return { x, y };
				}
			}
		}
	}
	return undefined;
}

// 点中哪个焊盘：落在里面的优先，不然取 reach（µm）以内最近的
export function pickPad(pads: Pad[], x: number, y: number, reach = 0): number {
	let best = -1;
	let bestDist = reach;
	for (const [i, pad] of pads.entries()) {
		if (inside(pad.paths, x, y)) {
			return i;
		}
		if (reach > 0) {
			const d = distanceTo(pad.paths, x, y);
			if (d <= bestDist) {
				bestDist = d;
				best = i;
			}
		}
	}
	return best;
}

function distanceTo(paths: Paths, x: number, y: number): number {
	let best = Infinity;
	for (const path of paths) {
		for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
			const a = path[j];
			const b = path[i];
			const dx = b.X - a.X;
			const dy = b.Y - a.Y;
			const len2 = dx * dx + dy * dy;
			const t = len2 ? Math.max(0, Math.min(1, ((x - a.X) * dx + (y - a.Y) * dy) / len2)) : 0;
			best = Math.min(best, Math.hypot(a.X + dx * t - x, a.Y + dy * t - y));
		}
	}
	return best;
}

export function findEdit(edits: PadEdit[], pad: Pad): PadEdit | undefined {
	return edits.find(e => inside(pad.paths, e.x, e.y));
}

function scalePaths(paths: Paths, k: number, c: { x: number; y: number }): Paths {
	return paths.map(path => path.map(p => ({ X: Math.round(c.x + (p.X - c.x) * k), Y: Math.round(c.y + (p.Y - c.y) * k) })));
}

export interface EditedPaste {
	paste: Paths;
	// 实际生效的改动数（锚点没落在任何焊盘上的不算）
	off: number;
	scaled: number;
}

export function applyPadEdits(paste: Paths, edits: PadEdit[]): EditedPaste {
	if (!edits.length) {
		return { paste, off: 0, scaled: 0 };
	}
	const out: Paths = [];
	let off = 0;
	let scaled = 0;
	for (const pad of splitPads(paste)) {
		const edit = findEdit(edits, pad);
		const k = edit ? Math.max(0, Math.min(1, edit.scale)) : 1;
		if (k <= 0) {
			off++;
			continue;
		}
		if (k < 1) {
			scaled++;
			out.push(...scalePaths(pad.paths, k, pad.center).filter(p => Math.abs(pathArea(p)) > 0));
			continue;
		}
		out.push(...pad.paths);
	}
	return { paste: out, off, scaled };
}

// 改动表：同一个焊盘只留一条，改回原样就删掉
export function setPadEdit(edits: PadEdit[], pads: Pad[], index: number, scale: number): PadEdit[] {
	const pad = pads[index];
	if (!pad) {
		return edits;
	}
	const rest = edits.filter(e => !inside(pad.paths, e.x, e.y));
	if (scale >= 1) {
		return rest;
	}
	return [...rest, { x: pad.anchor.x, y: pad.anchor.y, scale: Math.max(0, Math.round(scale * 100) / 100) }];
}

export function setPadEdits(edits: PadEdit[], pads: Pad[], indices: Iterable<number>, scale: number): PadEdit[] {
	let next = edits;
	for (const index of indices) {
		next = setPadEdit(next, pads, index, scale);
	}
	return next;
}
