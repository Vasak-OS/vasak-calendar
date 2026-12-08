/**
 * Objetivos recurrentes (`vasak-calendar#10`, Fase 1): el módulo puro
 * `tools/goals.ts` y la orquestación de `createGoal` en el composable.
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { effectScope } from 'vue';
import { useCalendario } from '@/composables/use-calendario';
import {
	buildGoalBlocks,
	buildGoalTemplate,
	GOAL_PROP,
	GOAL_SPEC_PROP,
	type GoalSpec,
	goalBlocksInWeek,
	goalBlocksOf,
	goalProgress,
	goalTemplateOf,
	missedBlocks,
	parseGoalSpec,
	relocationPlan,
	serializeGoalSpec,
	weekKeys,
	weekStartOf,
} from '@/tools/goals';
import type { CalendarEvent } from '@/tools/mes';
import { invocations, olvidarTodo, setAnswer, setFailure } from './dobles';

const SPEC: GoalSpec = {
	perPeriod: 3,
	blockMinutes: 60,
	hours: [18, 21],
	days: [1, 2, 3, 4, 5],
	period: 'week',
};

/** Una variante válida de `SPEC` con un campo pisado. */
function spec(cambio: Record<string, unknown>): string {
	return JSON.stringify({ ...SPEC, ...cambio });
}

describe('parseGoalSpec / serializeGoalSpec', () => {
	test('la especificación sobrevive el viaje de ida y vuelta', () => {
		expect(parseGoalSpec(serializeGoalSpec(SPEC))).toEqual(SPEC);
	});

	test('un JSON roto o que no es un objeto no es un objetivo', () => {
		expect(parseGoalSpec('{no es json')).toBeNull();
		expect(parseGoalSpec('null')).toBeNull();
		expect(parseGoalSpec('3')).toBeNull();
	});

	test('sólo el período semanal es válido', () => {
		expect(parseGoalSpec(spec({ period: 'month' }))).toBeNull();
	});

	test('perPeriod fuera de 1 a 21 se rechaza', () => {
		expect(parseGoalSpec(spec({ perPeriod: 0 }))).toBeNull();
		expect(parseGoalSpec(spec({ perPeriod: 22 }))).toBeNull();
		expect(parseGoalSpec(spec({ perPeriod: 1.5 }))).toBeNull();
		expect(parseGoalSpec(spec({ perPeriod: 21 }))?.perPeriod).toBe(21);
	});

	test('blockMinutes fuera de 1 a 1440 se rechaza', () => {
		expect(parseGoalSpec(spec({ blockMinutes: 0 }))).toBeNull();
		expect(parseGoalSpec(spec({ blockMinutes: 1441 }))).toBeNull();
		expect(parseGoalSpec(spec({ blockMinutes: 1440 }))?.blockMinutes).toBe(1440);
	});

	test('un horario mal formado o con desde >= hasta se rechaza', () => {
		expect(parseGoalSpec(spec({ hours: [18] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: [18, 18] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: [20, 9] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: ['9', '12'] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: [-1, 5] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: [0, 25] }))).toBeNull();
		expect(parseGoalSpec(spec({ hours: [0, 24] }))?.hours).toEqual([0, 24]);
	});

	test('days vacío o fuera de 0 a 6 se rechaza', () => {
		expect(parseGoalSpec(spec({ days: [] }))).toBeNull();
		expect(parseGoalSpec(spec({ days: [7] }))).toBeNull();
		expect(parseGoalSpec(spec({ days: [-1, 2] }))).toBeNull();
		expect(parseGoalSpec(spec({ days: 'lunes' }))).toBeNull();
	});

	test('days se deduplica y se ordena', () => {
		expect(parseGoalSpec(spec({ days: [5, 1, 5, 0, 1] }))?.days).toEqual([0, 1, 5]);
	});
});

describe('weekStartOf', () => {
	test('el lunes de una semana es ella misma', () => {
		expect(weekStartOf('2026-12-07')).toBe('2026-12-07');
	});

	test('un día a mitad de semana retrocede hasta el lunes', () => {
		expect(weekStartOf('2026-12-10')).toBe('2026-12-07');
	});

	test('el domingo retrocede seis días, no avanza al lunes siguiente', () => {
		expect(weekStartOf('2026-12-13')).toBe('2026-12-07');
	});

	test('cruza el cambio de mes y de año', () => {
		expect(weekStartOf('2027-01-01')).toBe('2026-12-28');
	});
});

describe('buildGoalBlocks', () => {
	test('coloca perPeriod bloques en los primeros días aceptables, al comienzo del horario', () => {
		const bloques = buildGoalBlocks(SPEC, 'g1', 'Correr', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(bloques.map((b) => b.start.value)).toEqual([
			'20261207T180000Z',
			'20261208T180000Z',
			'20261209T180000Z',
		]);
		expect(bloques.map((b) => b.end.value)).toEqual([
			'20261207T190000Z',
			'20261208T190000Z',
			'20261209T190000Z',
		]);
		for (const b of bloques) {
			expect(b.summary).toBe('Correr');
			expect(b.x_props[GOAL_PROP]).toBe('g1');
		}
	});

	test('sólo usa los días aceptables y no pasa de los que haya', () => {
		// Sábado y domingo nada más: 2 bloques aunque se pidan 3.
		const finde: GoalSpec = { ...SPEC, days: [0, 6] };
		const bloques = buildGoalBlocks(finde, 'g1', 'Leer', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(bloques.map((b) => b.start.value.slice(0, 8))).toEqual(['20261212', '20261213']);
	});

	test('nunca coloca más de una vez por día', () => {
		const bloques = buildGoalBlocks({ ...SPEC, perPeriod: 21 }, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(bloques).toHaveLength(5);
	});

	test('un bloque que se pasa de la medianoche se recorta a 23:59', () => {
		const largo: GoalSpec = { ...SPEC, perPeriod: 1, blockMinutes: 120, hours: [22, 24] };
		const [b] = buildGoalBlocks(largo, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(b.start.value).toBe('20261207T220000Z');
		expect(b.end.value).toBe('20261207T235900Z');
	});

	test('con huso distinto de UTC la hora va como reloj de pared con TZID', () => {
		const [b] = buildGoalBlocks(
			{ ...SPEC, perPeriod: 1 },
			'g1',
			'X',
			'2026-12-07',
			'America/Argentina/Buenos_Aires',
			'2026-12-07', []
		);
		expect(b.start).toEqual({
			value: '20261207T180000',
			params: ['TZID=America/Argentina/Buenos_Aires'],
		});
	});

	test('con notBefore a mitad de semana no agenda los días ya pasados', () => {
		const bloques = buildGoalBlocks(SPEC, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-09T00:00', []);
		expect(bloques.map((b) => b.start.value.slice(0, 8))).toEqual([
			'20261209',
			'20261210',
			'20261211',
		]);
	});

	test('notBefore es inclusivo: el propio día cuenta', () => {
		const [b] = buildGoalBlocks({ ...SPEC, perPeriod: 1 }, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-08T00:00', []);
		expect(b.start.value.slice(0, 8)).toBe('20261208');
	});

	test('con notBefore anterior al comienzo de la semana se comporta como siempre', () => {
		const bloques = buildGoalBlocks(SPEC, 'g1', 'X', '2026-12-07', 'UTC', '2026-01-01T00:00', []);
		expect(bloques.map((b) => b.start.value.slice(0, 8))).toEqual(['20261207', '20261208', '20261209']);
	});

	test('con notBefore pasada la semana no agenda nada', () => {
		expect(buildGoalBlocks(SPEC, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-14T00:00', [])).toEqual([]);
	});

	test('un bloque de hoy que ya terminó no se agenda, uno que falta sí', () => {
		const una = { ...SPEC, perPeriod: 1, days: [4] };
		const manana: GoalSpec = { ...una, hours: [9, 10] };
		expect(buildGoalBlocks(manana, 'g', 'X', '2026-12-07', 'UTC', '2026-12-10T12:00', [])).toEqual([]);
		const tarde: GoalSpec = { ...una, hours: [13, 14] };
		const [b] = buildGoalBlocks(tarde, 'g', 'X', '2026-12-07', 'UTC', '2026-12-10T12:00', []);
		expect(b.start.value).toBe('20261210T130000Z');
	});

	test('hoy el hueco arranca en ahora: en curso entra si queda lugar, si no se saltea', () => {
		const una = { ...SPEC, perPeriod: 1, days: [4], blockMinutes: 120 };
		const [b] = buildGoalBlocks({ ...una, hours: [11, 14] }, 'g', 'X', '2026-12-07', 'UTC', '2026-12-10T12:00', []);
		expect(b.start.value).toBe('20261210T120000Z');
		expect(b.end.value).toBe('20261210T140000Z');
		expect(buildGoalBlocks({ ...una, hours: [11, 13] }, 'g', 'X', '2026-12-07', 'UTC', '2026-12-10T12:00', [])).toEqual([]);
	});

	test('un bloque más largo que la ventana no se agenda', () => {
		const largo: GoalSpec = { ...SPEC, perPeriod: 1, blockMinutes: 120, hours: [9, 10] };
		expect(buildGoalBlocks(largo, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-07', [])).toEqual([]);
	});

	test('un bloque que entra en la ventana queda entero', () => {
		const corto: GoalSpec = { ...SPEC, perPeriod: 1, blockMinutes: 60, hours: [9, 10] };
		const [b] = buildGoalBlocks(corto, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(b.end.value).toBe('20261207T100000Z');
		const medio: GoalSpec = { ...SPEC, perPeriod: 1, blockMinutes: 45, hours: [9, 12] };
		const [c] = buildGoalBlocks(medio, 'g1', 'X', '2026-12-07', 'UTC', '2026-12-07', []);
		expect(c.end.value).toBe('20261207T094500Z');
	});
});

describe('weekKeys', () => {
	test('son siete fechas consecutivas desde el lunes', () => {
		expect(weekKeys('2026-12-07')).toEqual([
			'2026-12-07',
			'2026-12-08',
			'2026-12-09',
			'2026-12-10',
			'2026-12-11',
			'2026-12-12',
			'2026-12-13',
		]);
	});

	test('cruza el cambio de mes y de año', () => {
		const dias = weekKeys('2026-12-28');
		expect(dias[3]).toBe('2026-12-31');
		expect(dias[4]).toBe('2027-01-01');
		expect(dias[6]).toBe('2027-01-03');
	});
});

describe('buildGoalTemplate', () => {
	test('es un evento de todo el día con el id y la spec', () => {
		const t = buildGoalTemplate(SPEC, 'g1', 'Correr', '2026-12-07');
		expect(t?.summary).toBe('Correr');
		expect(t?.start.value).toBe('20261207');
		expect(t?.end.value).toBe('20261208');
		expect(t?.start.params).toEqual(['VALUE=DATE']);
		expect(t?.x_props[GOAL_PROP]).toBe('g1');
		expect(parseGoalSpec(t?.x_props[GOAL_SPEC_PROP] ?? '')).toEqual(SPEC);
	});

	test('una fecha inválida no produce plantilla', () => {
		expect(buildGoalTemplate(SPEC, 'g1', 'X', 'ayer')).toBeNull();
	});
});

/** Un evento mínimo de un objetivo. */
function ev(goal: string | null, allDay: boolean, end = '2026-12-07T19:00:00Z'): CalendarEvent {
	return {
		uid: Math.random().toString(),
		title: 'X',
		start: '2026-12-07T18:00:00Z',
		end,
		all_day: allDay,
		recurring: false,
		shown_once: false,
		zone: '',
		calendar: 'a/1',
		color: null,
		goal,
	};
}

describe('goalBlocksOf / goalTemplateOf', () => {
	const eventos = [ev('g1', true), ev('g1', false), ev('g1', false), ev('g2', false), ev(null, false)];

	test('los bloques son los eventos con hora del objetivo', () => {
		expect(goalBlocksOf(eventos, 'g1')).toHaveLength(2);
		expect(goalBlocksOf(eventos, 'g2')).toHaveLength(1);
		expect(goalBlocksOf(eventos, 'nada')).toHaveLength(0);
	});

	test('la plantilla es el evento de todo el día del objetivo', () => {
		expect(goalTemplateOf(eventos, 'g1')?.all_day).toBe(true);
		expect(goalTemplateOf(eventos, 'g2')).toBeUndefined();
	});
});

/** Un bloque con hora de inicio dada. */
function bloqueEn(goal: string, start: string): CalendarEvent {
	return { ...ev(goal, false), start, end: start };
}

describe('goalBlocksInWeek', () => {
	const eventos = [
		bloqueEn('g1', '2026-12-07T18:00:00Z'), // lunes de la semana
		bloqueEn('g1', '2026-12-13T18:00:00Z'), // domingo de la semana
		bloqueEn('g1', '2026-12-14T18:00:00Z'), // lunes siguiente
		bloqueEn('g1', '2026-12-06T18:00:00Z'), // domingo anterior
		bloqueEn('g2', '2026-12-08T18:00:00Z'), // otro objetivo
		ev('g1', true), // la plantilla no es bloque
	];

	test('deja sólo los bloques del objetivo dentro de la semana', () => {
		const r = goalBlocksInWeek(eventos, 'g1', '2026-12-07', 'UTC');
		expect(r.map((b) => b.start)).toEqual(['2026-12-07T18:00:00Z', '2026-12-13T18:00:00Z']);
	});

	test('un bloque de otro objetivo queda afuera', () => {
		expect(goalBlocksInWeek(eventos, 'g2', '2026-12-07', 'UTC')).toHaveLength(1);
		expect(goalBlocksInWeek(eventos, 'nada', '2026-12-07', 'UTC')).toHaveLength(0);
	});

	test('mira el día civil en la zona de la agenda, no en UTC', () => {
		// 02:00Z del lunes 14 es todavía el domingo 13 en Buenos Aires (UTC-3).
		const e = [bloqueEn('g1', '2026-12-14T02:00:00Z')];
		expect(goalBlocksInWeek(e, 'g1', '2026-12-07', 'America/Argentina/Buenos_Aires')).toHaveLength(1);
		expect(goalBlocksInWeek(e, 'g1', '2026-12-07', 'UTC')).toHaveLength(0);
	});
});

describe('goalProgress', () => {
	const hecho = (end: string) => ({ ...ev('g', false, end), goal_done: true });
	const bloques = [
		hecho('2026-12-07T19:00:00Z'),
		hecho('2026-12-08T19:00:00Z'),
		ev('g', false, '2026-12-09T19:00:00Z'),
	];

	test('cuenta sólo los bloques marcados hechos', () => {
		expect(goalProgress(bloques, 3)).toEqual({ done: 2, total: 3 });
	});

	test('un bloque pasado sin marcar no cuenta como hecho', () => {
		const pasados = [ev('g', false, '2020-01-01T00:00:00Z'), ev('g', false, '2020-01-02T00:00:00Z')];
		expect(goalProgress(pasados, 2)).toEqual({ done: 0, total: 2 });
	});

	test('goal_done en false no cuenta', () => {
		expect(goalProgress([{ ...ev('g', false), goal_done: false }], 1).done).toBe(0);
	});

	test('no se desborda de la meta', () => {
		expect(goalProgress(bloques, 1)).toEqual({ done: 1, total: 1 });
	});
});

describe('missedBlocks', () => {
	const ahora = '2026-12-08T20:00:00Z';
	const pasadoSinMarcar = ev('g', false, '2026-12-07T19:00:00Z');
	const pasadoHecho = { ...ev('g', false, '2026-12-07T19:00:00Z'), goal_done: true };
	const enCurso = ev('g', false, '2026-12-08T21:00:00Z');
	const futuro = ev('g', false, '2026-12-10T19:00:00Z');

	test('un bloque pasado y sin marcar es perdido', () => {
		expect(missedBlocks([pasadoSinMarcar], ahora)).toEqual([pasadoSinMarcar]);
	});

	test('uno en curso, uno futuro y uno hecho no son perdidos', () => {
		expect(missedBlocks([enCurso, futuro, pasadoHecho], ahora)).toEqual([]);
	});

	test('uno que termina justo ahora ya es perdido', () => {
		expect(missedBlocks([ev('g', false, ahora)], ahora)).toHaveLength(1);
	});
});

describe('relocationPlan (Fase 3)', () => {
	// Semana del lunes 7; hoy es miércoles 9 a mediodía: quedan miércoles a viernes.
	const SEMANA = '2026-12-07';
	const AHORA = '2026-12-09T12:00';
	const bloque = (end: string) => ({ ...ev('g', false, end), uid: `a/${end}` });
	const lun = bloque('2026-12-07T19:00:00Z');
	const mar = bloque('2026-12-08T19:00:00Z');
	const plan = (perdidos: CalendarEvent[], events: CalendarEvent[] = []) =>
		relocationPlan(SPEC, perdidos, events, SEMANA, 'UTC', AHORA);

	test('mueve un perdido al primer hueco futuro de la semana', () => {
		const [m] = plan([lun]);
		expect(m.event).toBe(lun);
		expect(m.start.value).toBe('20261209T180000Z');
		expect(m.end.value).toBe('20261209T190000Z');
	});

	test('no pisa lo que ya está en la agenda', () => {
		const ocupado = { ...ev(null, false, '2026-12-09T19:00:00Z'), start: '2026-12-09T18:00:00Z' };
		const [m] = plan([lun], [ocupado]);
		expect(m.start.value).toBe('20261209T190000Z');
	});

	test('dos perdidos no caen en el mismo hueco', () => {
		const [a, b] = plan([lun, mar]);
		expect(a.start.value).toBe('20261209T180000Z');
		expect(b.start.value).toBe('20261210T180000Z');
	});

	test('si no quedan huecos, los que sobran se dejan donde están', () => {
		const cuatro = [lun, mar, bloque('x1'), bloque('x2')];
		expect(plan(cuatro)).toHaveLength(3); // miércoles, jueves y viernes
		// Sin días libres a partir de ahora (sábado), no se mueve ninguno.
		expect(relocationPlan(SPEC, [lun], [], SEMANA, 'UTC', '2026-12-12T12:00')).toEqual([]);
	});

	test('es idempotente: aplicado el plan, no hay nada más que mover', () => {
		const ahoraIso = '2026-12-09T12:00:00Z';
		const movidos = plan([lun, mar]).map((m) => ({
			...m.event,
			start: m.start.value,
			end: m.end.value,
		}));
		// El destino cae en el futuro: ya no son perdidos.
		const isoDe = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}T${v.slice(9, 11)}:${v.slice(11, 13)}:00Z`;
		const aplicados = movidos.map((m) => ({ ...m, start: isoDe(m.start), end: isoDe(m.end) }));
		expect(missedBlocks(aplicados, ahoraIso)).toEqual([]);
		expect(plan(missedBlocks(aplicados, ahoraIso), aplicados)).toEqual([]);
	});
});

describe('buildGoalBlocks: esquiva huecos (Fase 2)', () => {
	const ev = (start: string, end: string, extra: Partial<CalendarEvent> = {}) =>
		({ uid: 'u', title: 'E', start, end, all_day: false, recurring: false, shown_once: false, zone: '', calendar: 'c', color: null, ...extra }) as CalendarEvent;
	const una: GoalSpec = { ...SPEC, perPeriod: 1, days: [1] };

	test('con un evento en el comienzo del horario, el bloque arranca después y no encima', () => {
		const [b] = buildGoalBlocks(una, 'g', 'X', '2026-12-07', 'UTC', '2026-12-07', [
			ev('2026-12-07T18:00:00Z', '2026-12-07T19:00:00Z'),
		]);
		expect(b.start.value).toBe('20261207T190000Z');
		expect(b.end.value).toBe('20261207T200000Z');
	});

	test('un evento de todo el día no corre el bloque', () => {
		const [b] = buildGoalBlocks(una, 'g', 'X', '2026-12-07', 'UTC', '2026-12-07', [
			ev('2026-12-07T00:00:00Z', '2026-12-08T00:00:00Z', { all_day: true }),
		]);
		expect(b.start.value).toBe('20261207T180000Z');
	});

	test('un día lleno en la ventana se saltea y el bloque va al siguiente día aceptable', () => {
		const bloques = buildGoalBlocks({ ...SPEC, perPeriod: 1 }, 'g', 'X', '2026-12-07', 'UTC', '2026-12-07', [
			ev('2026-12-07T17:00:00Z', '2026-12-07T22:00:00Z'),
		]);
		expect(bloques.map((b) => b.start.value)).toEqual(['20261208T180000Z']);
	});

	test('si la semana entera está llena no agenda nada', () => {
		const lleno = [7, 8, 9, 10, 11].map((d) =>
			ev(`2026-12-${String(d).padStart(2, '0')}T18:00:00Z`, `2026-12-${String(d).padStart(2, '0')}T21:00:00Z`)
		);
		expect(buildGoalBlocks(SPEC, 'g', 'X', '2026-12-07', 'UTC', '2026-12-07', lleno)).toEqual([]);
	});

	test('hoy esquiva el evento y respeta la hora de ahora', () => {
		// Jueves 18:30, evento 19:00-19:30: el hueco desde ahora (18:30-19:00) no
		// alcanza una hora; el siguiente es 19:30.
		const hoy: GoalSpec = { ...SPEC, perPeriod: 1, days: [4] };
		const [b] = buildGoalBlocks(hoy, 'g', 'X', '2026-12-07', 'UTC', '2026-12-10T18:30', [
			ev('2026-12-10T19:00:00Z', '2026-12-10T19:30:00Z'),
		]);
		expect(b.start.value).toBe('20261210T193000Z');
	});

	test('sigue saltando los días pasados aunque estén libres', () => {
		const bloques = buildGoalBlocks(SPEC, 'g', 'X', '2026-12-07', 'UTC', '2026-12-09T00:00', [
			ev('2026-12-09T18:00:00Z', '2026-12-09T19:00:00Z'),
		]);
		expect(bloques.map((b) => b.start.value)).toEqual(['20261209T190000Z', '20261210T180000Z', '20261211T180000Z']);
	});
});

/** Corre `useCalendario` en un ámbito propio, que se cierra al terminar. */
function enUnAmbito<T>(uso: (cal: ReturnType<typeof useCalendario>) => Promise<T>): Promise<T> {
	const scope = effectScope();
	const cal = scope.run(() => useCalendario());
	if (!cal) {
		throw new Error('no se pudo crear el composable');
	}
	return uso(cal).finally(() => scope.stop());
}

const escrituras = () => invocations.filter((i) => i.command === 'put_event');
const cargas = () => invocations.filter((i) => i.command === 'store_events');

/** Congela el reloj y fija la zona de la agenda en UTC mientras corre `prueba`. */
async function conRelojEnUTC(instante: string, prueba: () => Promise<void>): Promise<void> {
	setSystemTime(new Date(instante));
	window.localStorage.setItem('vasak-calendar.zona', 'UTC');
	try {
		await prueba();
	} finally {
		window.localStorage.removeItem('vasak-calendar.zona');
		setSystemTime();
	}
}

describe('createGoal', () => {
	beforeEach(() => {
		olvidarTodo();
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', { available: true, calendarios: [], eventos: [], fallos: [] });
	});
	afterEach(olvidarTodo);

	test('escribe la plantilla all-day y un put_event por bloque, y relee una sola vez', async () => {
		// Lunes a primera hora: ninguna de las tres ventanas (lun-mié, 18:00) terminó.
		await conRelojEnUTC('2026-12-07T00:00:00Z', () =>
			enUnAmbito(async (cal) => {
			const antes = cargas().length;
			expect(await cal.createGoal(SPEC, '  Correr ', 'google/1')).toBeNull();

			const puestas = escrituras().map(
				(i) => i.args as { accountId: string; calendarId: string; payload: string; ifMatch: string }
			);
			// Plantilla + 3 bloques.
			expect(puestas).toHaveLength(4);
			for (const p of puestas) {
				expect(p.accountId).toBe('google');
				expect(p.calendarId).toBe('1');
				expect(p.ifMatch).toBe('');
			}
			const [plantilla, ...bloques] = puestas.map((p) => JSON.parse(p.payload));
			expect(plantilla.start.params).toEqual(['VALUE=DATE']);
			expect(plantilla.summary).toBe('Correr');
			const id = plantilla.x_props[GOAL_PROP];
			expect(id).toBeTruthy();
			expect(parseGoalSpec(plantilla.x_props[GOAL_SPEC_PROP])).toEqual(SPEC);
			for (const b of bloques) {
				expect(b.x_props).toEqual({ [GOAL_PROP]: id });
				expect(b.start.params).not.toEqual(['VALUE=DATE']);
			}
			expect(cargas().length - antes).toBe(1);
			})
		);
	});

	test('un objetivo creado a mitad de semana no escribe bloques antes de hoy', async () => {
		// Jueves 10 de diciembre: Lun-Mié ya pasaron, sólo quedan jueves y viernes.
		await conRelojEnUTC('2026-12-10T12:00:00Z', () =>
			enUnAmbito(async (cal) => {
				await cal.createGoal(SPEC, 'Correr', 'google/1');
				const puestas = escrituras().map((i) => JSON.parse((i.args as { payload: string }).payload));
				const bloques = puestas.slice(1);
				expect(bloques.map((b) => b.start.value.slice(0, 8))).toEqual(['20261210', '20261211']);
			})
		);
	});

	test('un objetivo creado después de la hora del bloque de hoy lo salta', async () => {
		// Jueves 20:30: desde ahora ya no entra una hora antes de las 21:00, empieza mañana.
		await conRelojEnUTC('2026-12-10T20:30:00Z', () =>
			enUnAmbito(async (cal) => {
				await cal.createGoal(SPEC, 'Correr', 'google/1');
				const puestas = escrituras().map((i) => JSON.parse((i.args as { payload: string }).payload));
				expect(puestas.slice(1).map((b) => b.start.value.slice(0, 8))).toEqual(['20261211']);
			})
		);
	});

	test('usa la hora de ahora y no la del heartbeat si la ventana quedó abierta horas', async () => {
		// El composable nace a las 08:00 (su `hoy` queda ahí); a las 20:30 se crea el
		// objetivo: desde ahí ya no entra el bloque de hoy y no se agenda.
		await conRelojEnUTC('2026-12-10T08:00:00Z', () =>
			enUnAmbito(async (cal) => {
				setSystemTime(new Date('2026-12-10T20:30:00Z'));
				await cal.createGoal(SPEC, 'Correr', 'google/1');
				const puestas = escrituras().map((i) => JSON.parse((i.args as { payload: string }).payload));
				expect(puestas.slice(1).map((b) => b.start.value.slice(0, 8))).toEqual(['20261211']);
			})
		);
	});

	test('un calendario mal formado o un nombre vacío no escribe nada', async () => {
		await enUnAmbito(async (cal) => {
			expect(await cal.createGoal(SPEC, 'X', 'sin-barra')).toBe('editor.faltaCalendario');
			expect(await cal.createGoal(SPEC, '   ', 'google/1')).toBe('editor.faltaTitulo');
			expect(escrituras()).toHaveLength(0);
		});
	});

	test('si un put_event falla corta, devuelve el error y no sigue escribiendo', async () => {
		setFailure('put_event', 'sin red');
		await enUnAmbito(async (cal) => {
			expect(await cal.createGoal(SPEC, 'Correr', 'google/1')).toContain('sin red');
			expect(escrituras()).toHaveLength(1);
		});
	});
});
