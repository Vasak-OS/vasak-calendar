/** Huecos libres (`vasak-calendar#10`, Fase 2): funciones puras de `tools/free-busy.ts`. */

import { describe, expect, test } from 'bun:test';
import { busyMinutesOnDay, firstFreeSlot } from '@/tools/free-busy';
import type { CalendarEvent } from '@/tools/mes';

function evento(start: string, end: string, cambio: Partial<CalendarEvent> = {}): CalendarEvent {
	return {
		uid: 'u',
		title: 'E',
		start,
		end,
		all_day: false,
		recurring: false,
		shown_once: false,
		zone: '',
		calendar: 'c',
		color: null,
		...cambio,
	} as CalendarEvent;
}

describe('firstFreeSlot', () => {
	test('con la ventana libre el hueco es el comienzo', () => {
		expect(firstFreeSlot([], 1080, 1260, 60)).toBe(1080);
	});

	test('un evento que ocupa el inicio empuja el comienzo a su fin', () => {
		expect(firstFreeSlot([{ from: 1080, to: 1140 }], 1080, 1260, 60)).toBe(1140);
	});

	test('junta los intervalos que se solapan', () => {
		const busy = [
			{ from: 1080, to: 1130 },
			{ from: 1120, to: 1170 },
		];
		expect(firstFreeSlot(busy, 1080, 1260, 60)).toBe(1170);
	});

	test('un intervalo contenido en otro más largo no corre el cursor hacia atrás', () => {
		const busy = [
			{ from: 1080, to: 1200 },
			{ from: 1100, to: 1110 },
		];
		expect(firstFreeSlot(busy, 1080, 1260, 60)).toBe(1200);
	});

	test('devuelve null si no entra', () => {
		expect(firstFreeSlot([{ from: 1080, to: 1230 }], 1080, 1260, 60)).toBeNull();
		expect(firstFreeSlot([], 1080, 1100, 60)).toBeNull();
	});

	test('respeta windowTo: el hueco no puede terminar después', () => {
		expect(firstFreeSlot([{ from: 1080, to: 1201 }], 1080, 1260, 60)).toBeNull();
		expect(firstFreeSlot([{ from: 1080, to: 1200 }], 1080, 1260, 60)).toBe(1200);
	});

	test('usa un hueco intermedio si entra', () => {
		const busy = [
			{ from: 1080, to: 1100 },
			{ from: 1200, to: 1230 },
		];
		expect(firstFreeSlot(busy, 1080, 1290, 60)).toBe(1100);
	});

	test('acepta busy desordenado y que sobresale de la ventana', () => {
		const busy = [
			{ from: 1140, to: 1200 },
			{ from: 0, to: 1100 },
			{ from: 1100, to: 1140 },
		];
		expect(firstFreeSlot(busy, 1080, 1300, 60)).toBe(1200);
	});
});

describe('busyMinutesOnDay', () => {
	test('ignora los eventos de todo el día', () => {
		const e = evento('2026-12-07T00:00:00Z', '2026-12-08T00:00:00Z', { all_day: true });
		expect(busyMinutesOnDay([e], '2026-12-07', 'UTC')).toEqual([]);
	});

	test('un evento con hora cuenta sus minutos de pared', () => {
		const e = evento('2026-12-07T18:00:00Z', '2026-12-07T19:30:00Z');
		expect(busyMinutesOnDay([e], '2026-12-07', 'UTC')).toEqual([{ from: 1080, to: 1170 }]);
	});

	test('un evento que cruza la medianoche se recorta a 0 y a 1440', () => {
		const e = evento('2026-12-06T22:00:00Z', '2026-12-08T02:00:00Z');
		expect(busyMinutesOnDay([e], '2026-12-07', 'UTC')).toEqual([{ from: 0, to: 1440 }]);
		expect(busyMinutesOnDay([e], '2026-12-06', 'UTC')).toEqual([{ from: 1320, to: 1440 }]);
		expect(busyMinutesOnDay([e], '2026-12-08', 'UTC')).toEqual([{ from: 0, to: 120 }]);
	});

	test('un evento de otro día no cuenta', () => {
		const e = evento('2026-12-08T18:00:00Z', '2026-12-08T19:00:00Z');
		expect(busyMinutesOnDay([e], '2026-12-07', 'UTC')).toEqual([]);
	});

	test('la zona corre los minutos', () => {
		const e = evento('2026-12-07T21:00:00Z', '2026-12-07T22:00:00Z');
		// Buenos Aires es UTC-3: 18:00-19:00 de pared.
		expect(busyMinutesOnDay([e], '2026-12-07', 'America/Argentina/Buenos_Aires')).toEqual([
			{ from: 1080, to: 1140 },
		]);
	});
});
