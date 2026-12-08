/**
 * Objetivos recurrentes (`vasak-calendar#10`, Fase 1), enfoque B: cada hábito
 * vive en el servidor como eventos de verdad, marcados con la propiedad
 * `X-VASAK-GOAL` para poder agruparlos y contar «2 de 3» esta semana.
 *
 * ── Qué es cada cosa ─────────────────────────────────────────────────────────
 *
 * - La **definición** del objetivo es un evento **plantilla** de todo-el-día que
 *   lleva `X-VASAK-GOAL:<id>` **y** `X-VASAK-GOAL-SPEC:<json>` con los parámetros
 *   (cuántas veces por semana, cuánto dura cada bloque, en qué horario). El
 *   `SUMMARY` es el nombre visible del hábito.
 * - Cada **bloque** es un evento con hora que lleva sólo `X-VASAK-GOAL:<id>`. Es
 *   un evento común: se ve, se mueve y se completa como cualquier otro, y otros
 *   clientes lo ven igual.
 *
 * Se distingue la plantilla del bloque por ser de todo-el-día: la plantilla es
 * el marcador all-day, los bloques tienen hora. (La `SPEC` sólo llega en el
 * detalle, no en el listado del mes.)
 *
 * Este módulo es **puro**: arma los datos para escribir y cuenta el progreso, sin
 * tocar el `invoke`. Así se prueba sin Tauri.
 */

import { busyMinutesOnDay, firstFreeSlot } from '@/tools/free-busy';
import { allDayToIcal, dateTimeToIcal, type IcalDate } from '@/tools/ical-date';
import type { CalendarEvent } from '@/tools/mes';
import { civilDe, claveCivil } from '@/tools/zona';

/** El nombre de la propiedad `X-` del objetivo y de su especificación. */
export const GOAL_PROP = 'X-VASAK-GOAL';
export const GOAL_SPEC_PROP = 'X-VASAK-GOAL-SPEC';

/** Tope de veces por semana: un hábito más seguido que esto no es un objetivo. */
export const MAX_PER_PERIOD = 21;
/** Tope de la duración de un bloque, en minutos: un día entero. */
export const MAX_BLOCK_MINUTES = 24 * 60;

/**
 * La especificación de un objetivo que viaja en `X-VASAK-GOAL-SPEC` como JSON.
 *
 * `hours` es `[desde, hasta)` en horas locales (0..24); los bloques se colocan a
 * partir de `desde`. `days` son los días aceptables de la semana (0 = domingo …
 * 6 = sábado). En la Fase 1 `period` es siempre `week`.
 */
export interface GoalSpec {
	perPeriod: number;
	blockMinutes: number;
	hours: [number, number];
	days: number[];
	period: 'week';
}

/** Un bloque para crear: lo que consume `putEvent` más la marca del objetivo. */
export interface GoalBlock {
	summary: string;
	start: IcalDate;
	end: IcalDate;
	x_props: Record<string, string>;
}

/** Un id de objetivo nuevo: un UUID, el valor de `X-VASAK-GOAL`. */
export function newGoalId(): string {
	return crypto.randomUUID();
}

/** La `SPEC` como JSON para `X-VASAK-GOAL-SPEC`. */
export function serializeGoalSpec(spec: GoalSpec): string {
	return JSON.stringify(spec);
}

function wholeInRange(value: unknown, lo: number, hi: number): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= lo && value <= hi;
}

/**
 * Lee y valida una `SPEC` desde el JSON de `X-VASAK-GOAL-SPEC`. Devuelve `null`
 * si el JSON no parsea o algún campo está fuera de rango: una plantilla con una
 * spec rota se trata como «no es un objetivo», no se adivina.
 */
export function parseGoalSpec(json: string): GoalSpec | null {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		return null;
	}
	if (typeof raw !== 'object' || raw === null) {
		return null;
	}
	const o = raw as Record<string, unknown>;
	if (o.period !== 'week') {
		return null;
	}
	if (!wholeInRange(o.perPeriod, 1, MAX_PER_PERIOD)) {
		return null;
	}
	if (!wholeInRange(o.blockMinutes, 1, MAX_BLOCK_MINUTES)) {
		return null;
	}
	if (
		!Array.isArray(o.hours) ||
		o.hours.length !== 2 ||
		!wholeInRange(o.hours[0], 0, 23) ||
		!wholeInRange(o.hours[1], 1, 24) ||
		(o.hours[0] as number) >= (o.hours[1] as number)
	) {
		return null;
	}
	if (
		!Array.isArray(o.days) ||
		o.days.length === 0 ||
		!o.days.every((d) => wholeInRange(d, 0, 6))
	) {
		return null;
	}
	return {
		perPeriod: o.perPeriod,
		blockMinutes: o.blockMinutes,
		hours: [o.hours[0] as number, o.hours[1] as number],
		days: [...new Set(o.days as number[])].sort((a, b) => a - b),
		period: 'week',
	};
}

/**
 * El `AAAA-MM-DD` del comienzo de la semana que contiene a `day`: el lunes de
 * esa semana (la semana empieza el lunes). Sirve de referencia para colocar los
 * bloques y para contar el progreso del período.
 */
export function weekStartOf(day: string): string {
	const weekday = weekdayOf(day); // 0 = domingo … 6 = sábado
	const backToMonday = weekday === 0 ? 6 : weekday - 1;
	return addDays(day, -backToMonday);
}

/** Los siete `AAAA-MM-DD` de la semana que empieza en `weekStartDate`. */
export function weekKeys(weekStartDate: string): string[] {
	return Array.from({ length: 7 }, (_, i) => addDays(weekStartDate, i));
}

/** `AAAA-MM-DD` más `n` días, por fecha civil (sin arrastre de huso). */
function addDays(day: string, n: number): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) {
		return day;
	}
	const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	const moved = new Date(base + n * 86400000);
	const y = moved.getUTCFullYear();
	const mo = String(moved.getUTCMonth() + 1).padStart(2, '0');
	const d = String(moved.getUTCDate()).padStart(2, '0');
	return `${y}-${mo}-${d}`;
}

/** El día de la semana (0 = domingo … 6 = sábado) de un `AAAA-MM-DD`. */
function weekdayOf(day: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) {
		return 0;
	}
	return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

/** `HH:MM` de una hora entera (0..24), recortada a 23:59 para la hora 24. */
function wallTime(hour: number, minute: number): string {
	const h = Math.min(hour, 23);
	return `${String(h).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Coloca los bloques del objetivo para la semana que empieza en `weekStartDate`
 * (`AAAA-MM-DD`). **Esquiva lo que ya está en la agenda** (Fase 2): en cada día
 * aceptable busca el primer hueco libre dentro del horario `[hours[0], hours[1])`
 * donde entre un bloque de la duración pedida, mirando los `events` ya cargados
 * como ocupación (ver `free-busy.ts`). Pone un bloque por día, hasta llegar a
 * `perPeriod`; un día sin hueco suficiente se saltea.
 *
 * `notBefore` es el instante de pared actual (`AAAA-MM-DDTHH:MM`, en la zona de la
 * agenda). Un día pasado no se agenda, y en el día de hoy el hueco se busca a
 * partir de ahora: así un objetivo creado a mitad de semana no rellena los días
 * pasados, y uno creado pasada la hora de la ventana no agenda el bloque de hoy,
 * que si no contaría como cumplido apenas se crea (#96).
 *
 * `events` suele ser lo que hay cargado en la vista; la ocupación se mira contra
 * eso, no contra todo el servidor. Devuelve los bloques listos para `putEvent`,
 * cada uno marcado con `X-VASAK-GOAL:<goalId>`.
 */
export function buildGoalBlocks(
	spec: GoalSpec,
	goalId: string,
	name: string,
	weekStartDate: string,
	zone: string,
	notBefore: string,
	events: CalendarEvent[]
): GoalBlock[] {
	const blocks: GoalBlock[] = [];
	const [fromHour, toHour] = spec.hours;
	const windowFrom = fromHour * 60;
	const windowTo = toHour * 60;
	const nowDay = notBefore.slice(0, 10);
	const nowMinute = Number(notBefore.slice(11, 13)) * 60 + Number(notBefore.slice(14, 16));
	for (let offset = 0; offset < 7 && blocks.length < spec.perPeriod; offset++) {
		const day = addDays(weekStartDate, offset);
		if (!spec.days.includes(weekdayOf(day))) {
			continue;
		}
		// Día pasado: no se agenda. En el día de hoy el hueco arranca en «ahora», no
		// antes, para no proponer una hora ya ida.
		if (day < nowDay) {
			continue;
		}
		const earliest = day === nowDay ? Math.max(windowFrom, nowMinute) : windowFrom;
		const busy = busyMinutesOnDay(events, day, zone);
		const slot = firstFreeSlot(busy, earliest, windowTo, spec.blockMinutes);
		if (slot === null) {
			continue; // no entra un bloque hoy sin pisar nada: se saltea el día
		}
		const startWall = `${day}T${wallTime(Math.floor(slot / 60), slot % 60)}`;
		// `firstFreeSlot` garantiza `slot + blockMinutes <= windowTo <= 1440`; la hora
		// 24 (medianoche) se escribe 23:59, igual que el resto del calendario.
		const endMinute = slot + spec.blockMinutes;
		const endWall =
			endMinute >= MAX_BLOCK_MINUTES
				? `${day}T23:59`
				: `${day}T${wallTime(Math.floor(endMinute / 60), endMinute % 60)}`;
		const start = dateTimeToIcal(startWall, zone);
		const end = dateTimeToIcal(endWall, zone);
		if (!start || !end) {
			continue;
		}
		blocks.push({ summary: name, start, end, x_props: { [GOAL_PROP]: goalId } });
	}
	return blocks;
}

/** La plantilla del objetivo: el evento all-day que guarda su definición. */
export interface GoalTemplate {
	summary: string;
	start: IcalDate;
	end: IcalDate;
	x_props: Record<string, string>;
}

/**
 * Arma la plantilla del objetivo: un evento de todo-el-día en `weekStartDate`
 * con el nombre del hábito y las dos propiedades `X-` (el id y la spec). Es lo
 * que guarda la definición en el servidor para que se vea desde cualquier
 * cliente y haya respaldo.
 */
export function buildGoalTemplate(
	spec: GoalSpec,
	goalId: string,
	name: string,
	weekStartDate: string
): GoalTemplate | null {
	const start = allDayToIcal(weekStartDate);
	const end = allDayToIcal(addDays(weekStartDate, 1));
	if (!start || !end) {
		return null;
	}
	return {
		summary: name,
		start,
		end,
		x_props: { [GOAL_PROP]: goalId, [GOAL_SPEC_PROP]: serializeGoalSpec(spec) },
	};
}

/** Los bloques (eventos con hora) de un objetivo entre los eventos del mes. */
export function goalBlocksOf(events: CalendarEvent[], goalId: string): CalendarEvent[] {
	return events.filter((e) => e.goal === goalId && !e.all_day);
}

/**
 * Los bloques de un objetivo que caen en la semana que empieza en `weekStartDate`,
 * mirados en la zona de la agenda. Acota el conteo a la semana: un bloque movido a
 * otra semana (o de una semana vecina a la vista) no infla el «3 de 3» (#96).
 */
export function goalBlocksInWeek(
	events: CalendarEvent[],
	goalId: string,
	weekStartDate: string,
	zone: string
): CalendarEvent[] {
	const weekEnd = addDays(weekStartDate, 7);
	return goalBlocksOf(events, goalId).filter((b) => {
		const day = claveCivil(civilDe(new Date(b.start), zone));
		return day >= weekStartDate && day < weekEnd;
	});
}

/** La plantilla (evento all-day) de un objetivo, si está entre los eventos. */
export function goalTemplateOf(events: CalendarEvent[], goalId: string): CalendarEvent | undefined {
	return events.find((e) => e.goal === goalId && e.all_day);
}

/** El progreso del objetivo: cuántos bloques ya pasaron, sobre la meta. */
export interface GoalProgress {
	done: number;
	total: number;
}

/**
 * El progreso de un objetivo esta semana: `total` es la meta (`perPeriod`) y
 * `done` cuántos de sus bloques ya ocurrieron (su fin es anterior a `nowIso`).
 * En la Fase 1 «hecho» es «ya pasó»: sin una marca de completado todavía, lo que
 * cuenta es cuántos bloques de la semana quedaron atrás. `done` nunca pasa a
 * `total`, así que «3 de 3» no se desborda aunque haya bloques de más.
 */
export function goalProgress(blocks: CalendarEvent[], total: number, nowIso: string): GoalProgress {
	const done = blocks.filter((b) => b.end <= nowIso).length;
	return { done: Math.min(done, total), total };
}
