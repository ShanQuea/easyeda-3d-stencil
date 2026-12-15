// STEP（AP214）导出，给想在 CAD 里接着改的人。
// 钢网是 2.5D 的：每个区域的每一块拉伸成一个实体，全是平面：顶面、底面、每条边一块侧面。
// 网片和围框是分开的实体，CAD 里要合并自己并一下。圆弧在 Gerber 解析时已经离散成折线，
// 所以圆孔是一圈小平面，删孔、补面都没问题，只是没法按圆柱面去改半径
import type { Path } from './geom';
import type { StencilRegion } from './stencil';
import { islands, SCALE } from './geom';

function real(v: number): string {
	const r = Math.round(v * 1e6) / 1e6;
	const text = String(Object.is(r, -0) ? 0 : r);
	return /[.e]/.test(text) ? text : `${text}.`;
}

function str(text: string): string {
	// STEP 字符串只认 ASCII，单引号要双写；中文板名换成下划线
	return `'${text.replace(/[^\x20-\x7E]/g, '_').replace(/'/g, '\'\'')}'`;
}

// 去掉首尾重复和重合的相邻点，太短的边会让 CAD 报退化边
function tidy(path: Path): Path {
	const out: Path = [];
	for (const p of path) {
		const last = out[out.length - 1];
		if (!last || last.X !== p.X || last.Y !== p.Y) {
			out.push(p);
		}
	}
	while (out.length > 1 && out[0].X === out[out.length - 1].X && out[0].Y === out[out.length - 1].Y) {
		out.pop();
	}
	return out;
}

function signedArea(path: Path): number {
	let a = 0;
	for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
		a += path[j].X * path[i].Y - path[i].X * path[j].Y;
	}
	return a / 2;
}

type Ref = string;

class Writer {
	private readonly lines: string[] = [];
	private next = 1;
	private readonly dirs = new Map<string, Ref>();

	// 返回的是引用写法 #n，直接拼进别的实体里
	add(entity: string): Ref {
		const id = `#${this.next++}`;
		this.lines.push(`${id}=${entity};`);
		return id;
	}

	point(x: number, y: number, z: number): Ref {
		return this.add(`CARTESIAN_POINT('',(${real(x)},${real(y)},${real(z)}))`);
	}

	// 方向向量重复很多（±z、各条边的法向），同一个只写一次
	dir(x: number, y: number, z: number): Ref {
		const key = `${real(x)},${real(y)},${real(z)}`;
		let id = this.dirs.get(key);
		if (id === undefined) {
			id = this.add(`DIRECTION('',(${key}))`);
			this.dirs.set(key, id);
		}
		return id;
	}

	plane(origin: Ref, normal: Ref, ref: Ref): Ref {
		return this.add(`PLANE('',${this.add(`AXIS2_PLACEMENT_3D('',${origin},${normal},${ref})`)})`);
	}

	text(): string {
		return this.lines.join('\n');
	}
}

interface Loop {
	// 实体在边的左侧：外轮廓逆时针，孔顺时针
	pts: Array<{ x: number; y: number }>;
	bottom: Ref[];
	top: Ref[];
	vertical: Ref[];
}

function prism(w: Writer, outer: Path, holes: Path[], height: number): Ref | undefined {
	const rings = [outer, ...holes].map(tidy).filter(p => p.length >= 3);
	if (!rings.length || height <= 0) {
		return undefined;
	}
	const loops: Loop[] = rings.map((ring, k) => {
		// 外轮廓要逆时针，孔要顺时针
		const ccw = signedArea(ring) > 0;
		const oriented = (k === 0) === ccw ? ring : ring.slice().reverse();
		const pts = oriented.map(p => ({ x: p.X / SCALE, y: p.Y / SCALE }));
		const vb = pts.map(p => w.add(`VERTEX_POINT('',${w.point(p.x, p.y, 0)})`));
		const vt = pts.map(p => w.add(`VERTEX_POINT('',${w.point(p.x, p.y, height)})`));
		const n = pts.length;
		const line = (a: { x: number; y: number }, b: { x: number; y: number }, z: number, dz = 0): Ref => {
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const len = Math.hypot(dx, dy, dz);
			return w.add(`LINE('',${w.point(a.x, a.y, z)},${w.add(`VECTOR('',${w.dir(dx / len, dy / len, dz / len)},${real(len)})`)})`);
		};
		const bottom: Ref[] = [];
		const top: Ref[] = [];
		const vertical: Ref[] = [];
		for (let i = 0; i < n; i++) {
			const j = (i + 1) % n;
			bottom.push(w.add(`EDGE_CURVE('',${vb[i]},${vb[j]},${line(pts[i], pts[j], 0)},.T.)`));
			top.push(w.add(`EDGE_CURVE('',${vt[i]},${vt[j]},${line(pts[i], pts[j], height)},.T.)`));
			vertical.push(w.add(`EDGE_CURVE('',${vb[i]},${vt[i]},${line(pts[i], pts[i], 0, height)},.T.)`));
		}
		return { pts, bottom, top, vertical };
	});

	const oriented = (edge: Ref, same: boolean): Ref => w.add(`ORIENTED_EDGE('',*,*,${edge},${same ? '.T.' : '.F.'})`);
	const bound = (edges: Ref[], outerBound: boolean): Ref =>
		w.add(`${outerBound ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',${w.add(`EDGE_LOOP('',(${edges.join(',')}))`)},.T.)`);
	const face = (bounds: Ref[], surface: Ref): Ref =>
		w.add(`ADVANCED_FACE('',(${bounds.join(',')}),${surface},.T.)`);

	const faces: Ref[] = [];
	const xAxis = w.dir(1, 0, 0);
	// 顶面法向 +z：沿原方向走就是逆时针
	faces.push(face(
		loops.map((l, k) => bound(l.top.map(e => oriented(e, true)), k === 0)),
		w.plane(w.point(0, 0, height), w.dir(0, 0, 1), xAxis),
	));
	// 底面法向 -z：反过来走
	faces.push(face(
		loops.map((l, k) => bound(l.bottom.slice().reverse().map(e => oriented(e, false)), k === 0)),
		w.plane(w.point(0, 0, 0), w.dir(0, 0, -1), xAxis),
	));
	// 侧面：实体在边左侧，外法向朝右 (dy, -dx)；绕法向逆时针是 底边→右竖边→顶边反→左竖边反
	for (const l of loops) {
		const n = l.pts.length;
		for (let i = 0; i < n; i++) {
			const j = (i + 1) % n;
			const a = l.pts[i];
			const b = l.pts[j];
			const len = Math.hypot(b.x - a.x, b.y - a.y);
			const dx = (b.x - a.x) / len;
			const dy = (b.y - a.y) / len;
			const edges = [oriented(l.bottom[i], true), oriented(l.vertical[j], true), oriented(l.top[i], false), oriented(l.vertical[i], false)];
			faces.push(face([bound(edges, true)], w.plane(w.point(a.x, a.y, 0), w.dir(dy, -dx, 0), w.dir(dx, dy, 0))));
		}
	}
	const shell = w.add(`CLOSED_SHELL('',(${faces.join(',')}))`);
	return w.add(`MANIFOLD_SOLID_BREP('',${shell})`);
}

export function toStep(regions: StencilRegion[], title = 'EasyEDA 3D Stencil'): string {
	const w = new Writer();
	const context = w.add('APPLICATION_CONTEXT(\'core data for automotive mechanical design processes\')');
	w.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${context})`);
	const productContext = w.add(`PRODUCT_CONTEXT('',${context},'mechanical')`);
	const definitionContext = w.add(`PRODUCT_DEFINITION_CONTEXT('part definition',${context},'design')`);
	const product = w.add(`PRODUCT(${str(title)},${str(title)},'',(${productContext}))`);
	w.add(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${product}))`);
	const formation = w.add(`PRODUCT_DEFINITION_FORMATION('','',${product})`);
	const definition = w.add(`PRODUCT_DEFINITION('design','',${formation},${definitionContext})`);
	const shape = w.add(`PRODUCT_DEFINITION_SHAPE('','',${definition})`);
	const length = w.add('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))');
	const angle = w.add('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))');
	const solidAngle = w.add('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
	const uncertainty = w.add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-04),${length},'distance_accuracy_value','confusion accuracy')`);
	const geometry = w.add(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncertainty}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${length},${angle},${solidAngle}))REPRESENTATION_CONTEXT('',''))`);
	const placement = w.add(`AXIS2_PLACEMENT_3D('',${w.point(0, 0, 0)},${w.dir(0, 0, 1)},${w.dir(1, 0, 0)})`);

	const solids: Ref[] = [];
	for (const region of regions) {
		for (const island of islands(region.paths)) {
			const solid = prism(w, island.outer, island.holes, region.height);
			if (solid !== undefined) {
				solids.push(solid);
			}
		}
	}
	const representation = w.add(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(title)},(${[placement, ...solids].join(',')}),${geometry})`);
	w.add(`SHAPE_DEFINITION_REPRESENTATION(${shape},${representation})`);

	const stamp = new Date().toISOString().slice(0, 19);
	return [
		'ISO-10303-21;',
		'HEADER;',
		`FILE_DESCRIPTION((${str(title)}),'2;1');`,
		`FILE_NAME(${str(title)},'${stamp}',(''),(''),'EasyEDA 3D Stencil','EasyEDA 3D Stencil','');`,
		'FILE_SCHEMA((\'AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }\'));',
		'ENDSEC;',
		'DATA;',
		w.text(),
		'ENDSEC;',
		'END-ISO-10303-21;',
		'',
	].join('\n');
}
