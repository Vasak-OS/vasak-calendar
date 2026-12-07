/**
 * Las tareas en la grilla: en qué día y a qué hora caen por su vencimiento, y el
 * parche de reservarles o moverles el rato. Se comprueba que la hora sale de la
 * zona de la agenda y que una tarea sin fecha no aparece en ninguna grilla.
 */

import { describe, expect, test } from 'bun:test';
import type { Task } from '@/composables/use-tasks';
import {
	buildTaskDueChange,
	datedTasksOf,
	draggedTaskMinute,
	isTaskSlotDraggable,
	LAST_TASK_SLOT,
	laneTaskMarkers,
	taskDueDayKey,
	taskDueMinutes,
	taskSlotPicker,
} from '@/tools/task-grid';

const UTC = 'UTC';
const BA = 'America/Argentina/Buenos_Aires'; // UTC-3 todo el año

const task = (patch: Partial<Task> = {}): Task => ({
	task_id: 'acc1/7',
	calendar_id: 'acc1/3',
	title: 'Entregar informe',
	due: '2026-09-20T15:30:00Z',
	all_day: false,
	status: 'needs-action',
	done: false,
	color: null,
	etag: '"abc"',
	...patch,
});

describe('una tarea con vencimiento con hora', () => {
	test('aparece en su día y da su minuto, leídos en la zona de la agenda', () => {
		// 02:30 UTC del 21 es las 23:30 del 20 en Buenos Aires.
		const t = task({ due: '2026-09-21T02:30:00Z' });
		expect(taskDueDayKey(t, BA)).toBe('2026-09-20');
		expect(taskDueMinutes(t, BA)).toBe(23 * 60 + 30);
		expect(datedTasksOf([t], '2026-09-20', BA)).toEqual([t]);
		expect(datedTasksOf([t], '2026-09-21', BA)).toEqual([]);
		// En UTC, la misma tarea cae al día siguiente.
		expect(taskDueDayKey(t, UTC)).toBe('2026-09-21');
		expect(taskDueMinutes(t, UTC)).toBe(2 * 60 + 30);
	});
});

describe('una tarea de todo el día', () => {
	test('cae en su día leído en UTC, sin correrse por la zona, y no tiene minuto', () => {
		const t = task({ due: '2026-09-20T00:00:00Z', all_day: true });
		expect(taskDueDayKey(t, BA)).toBe('2026-09-20');
		expect(datedTasksOf([t], '2026-09-20', BA)).toEqual([t]);
		expect(datedTasksOf([t], '2026-09-19', BA)).toEqual([]);
		expect(taskDueMinutes(t, BA)).toBeNull();
	});
});

describe('una tarea sin fecha', () => {
	test('no aparece en ninguna grilla', () => {
		const sin = task({ due: null });
		const sinCampo = task({ task_id: 'acc1/8', due: undefined });
		expect(taskDueDayKey(sin, BA)).toBeNull();
		expect(taskDueMinutes(sin, BA)).toBeNull();
		for (const day of ['2026-09-19', '2026-09-20', '2026-09-21', '1970-01-01']) {
			expect(datedTasksOf([sin, sinCampo], day, BA)).toEqual([]);
		}
	});

	test('un vencimiento ilegible tampoco cae en ningún día', () => {
		const roto = task({ due: 'no-es-una-fecha' });
		expect(taskDueDayKey(roto, UTC)).toBeNull();
		expect(taskDueMinutes(roto, UTC)).toBeNull();
	});

	test('entre varias, sólo entran las que vencen ese día', () => {
		const a = task({ task_id: 'acc1/1', due: '2026-09-20T15:00:00Z' });
		const b = task({ task_id: 'acc1/2', due: '2026-09-21T15:00:00Z' });
		const c = task({ task_id: 'acc1/3', due: null });
		expect(datedTasksOf([a, b, c], '2026-09-20', UTC)).toEqual([a]);
	});
});

describe('reservar o mover el rato', () => {
	test('emite el DUE con hora en la zona de la agenda y los ids partidos', () => {
		const change = buildTaskDueChange(task(), BA, '2026-09-20T15:30');
		expect(change).toEqual({
			accountId: 'acc1',
			calendarId: '3',
			payload: { id: 7, due: { value: '20260920T153000', params: [`TZID=${BA}`] } },
		});
	});

	test('en UTC el DUE lleva la Z y ningún TZID', () => {
		const change = buildTaskDueChange(task(), UTC, '2026-09-20T15:30');
		expect(change?.payload).toEqual({ id: 7, due: { value: '20260920T153000Z', params: [] } });
	});

	test('sólo lleva id y due: no toca el resto de la tarea', () => {
		const change = buildTaskDueChange(task({ title: 'otro', status: 'completed' }), UTC, '2026-09-20T10:00');
		expect(Object.keys(change?.payload ?? {}).sort()).toEqual(['due', 'id']);
	});

	test('no emite nada si la tarea no se puede escribir o el picker no sirve', () => {
		expect(buildTaskDueChange(task({ task_id: 'acc1/abc' }), UTC, '2026-09-20T10:00')).toBeNull();
		expect(buildTaskDueChange(task({ task_id: 'sin-barra' }), UTC, '2026-09-20T10:00')).toBeNull();
		expect(buildTaskDueChange(task({ task_id: 'acc1/0' }), UTC, '2026-09-20T10:00')).toBeNull();
		expect(buildTaskDueChange(task({ calendar_id: 'sin-barra' }), UTC, '2026-09-20T10:00')).toBeNull();
		expect(buildTaskDueChange(task(), UTC, 'mañana')).toBeNull();
		expect(buildTaskDueChange(task(), UTC, '')).toBeNull();
	});
});

describe('el picker y el arrastre del marcador', () => {
	test('taskSlotPicker arma AAAA-MM-DDTHH:MM del minuto en ese día', () => {
		expect(taskSlotPicker('2026-09-20', 0)).toBe('2026-09-20T00:00');
		expect(taskSlotPicker('2026-09-20', 15 * 60 + 30)).toBe('2026-09-20T15:30');
		expect(taskSlotPicker('2026-09-20', 23 * 60 + 45)).toBe('2026-09-20T23:45');
	});

	test('mover encaja en múltiplos de 15 minutos', () => {
		expect(draggedTaskMinute(600, 7)).toBe(600);
		expect(draggedTaskMinute(600, 8)).toBe(615);
		expect(draggedTaskMinute(600, 22)).toBe(615);
		expect(draggedTaskMinute(600, -40)).toBe(555);
	});

	test('mover no pasa del último slot del día (23:45), para que el DUE no se vaya de día', () => {
		expect(draggedTaskMinute(30, -120)).toBe(0);
		expect(draggedTaskMinute(1400, 600)).toBe(LAST_TASK_SLOT); // 23:45, no 24:00
		expect(LAST_TASK_SLOT).toBe(23 * 60 + 45);
	});

	test('arrastrar hasta el fondo y pasarlo al picker queda en el mismo día', () => {
		const minute = draggedTaskMinute(1400, 600);
		expect(taskSlotPicker('2026-09-20', minute)).toBe('2026-09-20T23:45');
	});
});

describe('repartir marcadores que caen a la misma hora', () => {
	test('dos a la misma hora van a sub-columnas distintas de ancho 1/2', () => {
		const laned = laneTaskMarkers([{ minute: 600 }, { minute: 600 }], 30);
		expect(laned.map((l) => [l.lane, l.lanes])).toEqual([
			[0, 2],
			[1, 2],
		]);
	});

	test('separados por más del hueco mínimo van cada uno a su propia columna', () => {
		const laned = laneTaskMarkers([{ minute: 600 }, { minute: 700 }], 30);
		expect(laned.every((l) => l.lane === 0 && l.lanes === 1)).toBe(true);
	});

	test('ordena por minuto y conserva el orden de entrada dentro de un grupo', () => {
		const a = { minute: 600, id: 'a' };
		const b = { minute: 600, id: 'b' };
		const c = { minute: 540, id: 'c' };
		const laned = laneTaskMarkers([a, b, c], 30);
		expect(laned.map((l) => l.item.id)).toEqual(['c', 'a', 'b']);
	});
});

describe('qué marcadores se pueden arrastrar', () => {
	test('con ETag, hora e ids escribibles, sí', () => {
		expect(isTaskSlotDraggable(task(), BA)).toBe(true);
	});

	test('sin ETag, no', () => {
		expect(isTaskSlotDraggable(task({ etag: null }), BA)).toBe(false);
		expect(isTaskSlotDraggable(task({ etag: undefined }), BA)).toBe(false);
		expect(isTaskSlotDraggable(task({ etag: '' }), BA)).toBe(false);
	});

	test('de todo el día o sin vencimiento, no', () => {
		expect(isTaskSlotDraggable(task({ all_day: true }), BA)).toBe(false);
		expect(isTaskSlotDraggable(task({ due: null }), BA)).toBe(false);
	});

	test('con ids que no se pueden escribir, no', () => {
		expect(isTaskSlotDraggable(task({ task_id: 'acc1/abc' }), BA)).toBe(false);
		expect(isTaskSlotDraggable(task({ task_id: 'sin-barra' }), BA)).toBe(false);
		expect(isTaskSlotDraggable(task({ calendar_id: 'sin-barra' }), BA)).toBe(false);
	});
});
