/**
 * Las tareas en la grilla del calendario: en qué día caen por su vencimiento, en
 * qué minuto, y el parche conservador de reservarles o moverles el rato.
 *
 * ── Por qué una tarea no es un evento en la grilla ───────────────────────────
 *
 * Una tarea (`VTODO`) no tiene un tramo como un evento: tiene un **vencimiento**
 * (`DUE`) y nada más. El almacén —y vasak-accounts por debajo— sólo guarda y
 * devuelve el `DUE` de una tarea (no hay `DTSTART`: ni la lectura lo trae ni
 * `TaskPatch` lo acepta), así que la única hora que una tarea puede tener en la
 * grilla, escribible y releíble, es la de su vencimiento. Por eso se dibuja como
 * un **marcador de vencimiento** —un punto en el tiempo— y no como un bloque que
 * ocupa de un comienzo a un fin: pintarla como bloque mentiría sobre la agenda
 * (vasak-calendar#9). «Reservar un rato» es ponerle ese `DUE` a una hora; mover
 * el marcador es cambiárselo.
 *
 * Va aparte de los componentes y sin nada de Vue por lo mismo que `mes.ts` y
 * `time-grid.ts`: una fecha leída en la zona equivocada cae un día —o una hora—
 * de lugar sin que nada avise, y acá se prueba sin montar nada. El vencimiento
 * con hora se lee en la zona de la agenda; el de todo-el-día en UTC (el almacén
 * lo guarda como la medianoche UTC de ese día, y leerlo en otra zona lo
 * correría), igual que en `task-display.ts` y `ical-date.ts`.
 */

import type { Task } from '@/composables/use-tasks';
import { splitGlobalId } from '@/tools/event-form';
import { type IcalDate, pickerToIcal } from '@/tools/ical-date';
import { dragRange, MINUTES_PER_DAY, minutesOfDay, SNAP_MINUTES } from '@/tools/time-grid';
import { civilDe, claveCivil } from '@/tools/zona';

/** El instante del vencimiento de una tarea, o `null` si no tiene o no se entiende. */
function dueInstant(task: Task): Date | null {
	if (!task.due) {
		return null;
	}
	const date = new Date(task.due);
	return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * La clave `AAAA-MM-DD` del día en que vence una tarea, o `null` si no tiene
 * vencimiento. El de todo-el-día se lee en UTC y el de con hora en la zona de la
 * agenda, para que caiga en el mismo día que dice `task-display.ts`.
 */
export function taskDueDayKey(task: Task, zone: string): string | null {
	const date = dueInstant(task);
	if (!date) {
		return null;
	}
	return claveCivil(civilDe(date, task.all_day ? 'UTC' : zone));
}

/**
 * Las tareas que vencen ese día, para dibujarlas en su celda de la grilla. Una
 * tarea **sin** vencimiento no cae en ningún día y queda fuera: no miente sobre
 * la agenda poniéndola en un día cualquiera.
 */
export function datedTasksOf(tasks: Task[], dayKey: string, zone: string): Task[] {
	return tasks.filter((task) => taskDueDayKey(task, zone) === dayKey);
}

/**
 * El minuto del día (0 a 1440) en que vence una tarea con hora, en la zona de la
 * agenda, para ubicar el marcador en la grilla horaria. `null` si la tarea es de
 * todo-el-día o no tiene vencimiento: ésa va en la franja de arriba, no en una
 * hora.
 */
export function taskDueMinutes(task: Task, zone: string): number | null {
	const date = dueInstant(task);
	if (!date || task.all_day) {
		return null;
	}
	return minutesOfDay(date, zone);
}

/**
 * Si se le puede reservar o mover el rato arrastrando el marcador: tiene ETag
 * (sin él la edición está en pausa, igual que un evento), ids que se pueden
 * escribir y un vencimiento con hora (el de todo-el-día no se arrastra en la
 * grilla horaria todavía).
 */
export function isTaskSlotDraggable(task: Task, zone: string): boolean {
	return (
		!!task.etag &&
		taskDueMinutes(task, zone) !== null &&
		localIdOf(task.task_id) !== null &&
		splitGlobalId(task.calendar_id) !== null
	);
}

/**
 * El vencimiento nuevo de una tarea soltada en `dayKey` al minuto `minute`
 * (0 a 1440), ya con el paso del arrastre aplicado, como valor de
 * `<input type="datetime-local">` (`AAAA-MM-DDTHH:MM`). Reusa el mismo encaje y
 * los mismos topes que un evento (`dragRange` de `time-grid.ts`): cae en
 * múltiplos de 15 min y no se sale del día.
 */
export function taskSlotPicker(dayKey: string, minute: number): string {
	return new Date(Date.parse(`${dayKey}T00:00:00Z`) + minute * 60_000).toISOString().slice(0, 16);
}

/** El último minuto del día en que puede caer un vencimiento: 23:45. */
export const LAST_TASK_SLOT = MINUTES_PER_DAY - SNAP_MINUTES;

/**
 * El minuto resultante de mover un marcador `deltaMin` minutos desde `minute`:
 * el marcador es un punto (un tramo de largo cero), así que mover corre su
 * comienzo con el mismo encaje y los mismos topes que un evento, pero sin pasar
 * del **último slot del día** (23:45). Sin ese tope, un arrastre hasta el fondo
 * daría las 24:00 —`taskSlotPicker` lo escribiría como la medianoche del día
 * **siguiente**—, y el vencimiento se iría de día sin que la vista previa lo
 * mostrara.
 */
export function draggedTaskMinute(minute: number, deltaMin: number): number {
	return Math.min(
		dragRange('move', { startMin: minute, endMin: minute }, deltaMin).startMin,
		LAST_TASK_SLOT
	);
}

/** Un marcador ubicado en una sub-columna, para repartir los que caen a la misma hora. */
export interface LanedMarker<T> {
	item: T;
	/** La sub-columna, desde 0. */
	lane: number;
	/** En cuántas sub-columnas se reparte su grupo: el ancho es `1 / lanes`. */
	lanes: number;
}

/**
 * Reparte en sub-columnas lado a lado los marcadores de tarea que caen a la
 * misma hora (a menos de `minGapMin` minutos), como `placeEvents` con los
 * eventos: dos tareas que vencen a las 10:00 no se tapan ni se roban el puntero.
 * Conserva el orden de entrada dentro de cada sub-columna.
 */
export function laneTaskMarkers<T extends { minute: number }>(
	markers: T[],
	minGapMin: number
): LanedMarker<T>[] {
	const items = markers
		.map((item) => ({ item, lane: 0, lanes: 1 }))
		.sort((a, b) => a.item.minute - b.item.minute);

	let group: LanedMarker<T>[] = [];
	let groupEnd = -Infinity;
	const closeGroup = () => {
		const lanes = group.reduce((max, it) => Math.max(max, it.lane + 1), 1);
		for (const it of group) it.lanes = lanes;
		group = [];
	};

	for (const it of items) {
		if (group.length > 0 && it.item.minute >= groupEnd) closeGroup();
		let lane = 0;
		while (group.some((g) => g.lane === lane && g.item.minute + minGapMin > it.item.minute)) lane++;
		it.lane = lane;
		group.push(it);
		groupEnd = Math.max(groupEnd, it.item.minute + minGapMin);
	}
	closeGroup();
	return items;
}

/**
 * El parche **conservador** de reservarle o moverle el rato a una tarea: sólo
 * `{ id, due }`, lo demás no se toca (ver `put_task` en `store.rs` y `TaskPatch`
 * en el servicio). La cuenta y el calendario salen del id global de la tarea.
 * `null` si algo no se puede escribir. El vencimiento va **con hora** (no
 * todo-el-día): un rato reservado en la grilla tiene una hora.
 */
export function buildTaskDueChange(
	task: Task,
	zone: string,
	picker: string
): { accountId: string; calendarId: string; payload: Record<string, unknown> } | null {
	const id = localIdOf(task.task_id);
	const calendar = splitGlobalId(task.calendar_id);
	const due: IcalDate | null = pickerToIcal(picker, zone, false);
	if (id === null || !calendar || !due) {
		return null;
	}
	return { accountId: calendar.accountId, calendarId: calendar.localId, payload: { id, due } };
}

/** El número local de un id global `cuenta/número`, o `null` si no tiene esa forma. */
function localIdOf(global: string): number | null {
	const parts = splitGlobalId(global);
	if (!parts) {
		return null;
	}
	const id = Number(parts.localId);
	return Number.isInteger(id) && id > 0 ? id : null;
}
