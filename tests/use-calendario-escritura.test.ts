/**
 * Las escrituras del composable: crear y borrar un evento.
 *
 * Lo que se comprueba es el puente con el programa —qué comando se llama, con
 * qué argumentos— y el borrado optimista, que saca el evento de la vista antes
 * de que el servidor conteste. La lógica de armar el parche vive en
 * `tools/event-form.ts` y se prueba aparte; acá se mira el orquesta.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { effectScope } from 'vue';
import { useCalendario } from '@/composables/use-calendario';
import type { CalendarEvent } from '@/tools/mes';
import { invocations, olvidarTodo, setAnswer, setFailure } from './dobles';

/** Un evento mínimo para la vista: para borrar sólo importa el `uid`. */
function evento(uid: string): CalendarEvent {
	return {
		uid,
		title: 'Reunión',
		start: '2026-09-15T14:00:00Z',
		end: '2026-09-15T15:00:00Z',
		all_day: false,
		recurring: false,
		shown_once: false,
		zone: '',
		calendar: 'google/1',
		color: null,
	};
}

/** Corre `useCalendario` en un ámbito propio, que se cierra al terminar. */
function enUnAmbito<T>(uso: (cal: ReturnType<typeof useCalendario>) => Promise<T>): Promise<T> {
	const scope = effectScope();
	const cal = scope.run(() => useCalendario());
	if (!cal) {
		throw new Error('no se pudo crear el composable');
	}
	return uso(cal).finally(() => scope.stop());
}

const escritos = () => invocations.filter((i) => i.command === 'put_event');

/** Lo último que se le pidió a un comando. */
function ultimaLlamada(comando: string): unknown {
	const suyas = invocations.filter((i) => i.command === comando);
	return suyas.at(-1)?.args;
}

beforeEach(() => {
	olvidarTodo();
});

afterEach(() => {
	olvidarTodo();
});

describe('crear', () => {
	test('llama a put_event con el parche serializado y sin ETag, y relee', async () => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', { available: true, calendarios: [], eventos: [], fallos: [] });

		await enUnAmbito(async (cal) => {
			const fallo = await cal.writeEvent('google', '1', { summary: 'Hola' }, '');
			expect(fallo).toBeNull();

			expect(ultimaLlamada('put_event')).toEqual({
				accountId: 'google',
				calendarId: '1',
				payload: JSON.stringify({ summary: 'Hola' }),
				ifMatch: '',
			});
			// Releyó: volvió a pedir los eventos del almacén.
			expect(invocations.some((i) => i.command === 'store_events')).toBe(true);
		});
	});

	test('un fallo del programa vuelve como texto para el formulario', async () => {
		setAnswer('listar_cuentas', []);
		setFailure('put_event', 'la fecha no sirve');

		await enUnAmbito(async (cal) => {
			const fallo = await cal.writeEvent('google', '1', {}, '');
			expect(fallo).toBe('la fecha no sirve');
		});
	});
});

describe('editar', () => {
	test('pasa el ETag como ifMatch y el parche con id', async () => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', { available: true, calendarios: [], eventos: [], fallos: [] });

		await enUnAmbito(async (cal) => {
			const fallo = await cal.writeEvent('google', '1', { id: 42, summary: 'Otro' }, '"etag-1"');
			expect(fallo).toBeNull();
			expect(ultimaLlamada('put_event')).toEqual({
				accountId: 'google',
				calendarId: '1',
				payload: JSON.stringify({ id: 42, summary: 'Otro' }),
				ifMatch: '"etag-1"',
			});
		});
	});
});

describe('conflictos', () => {
	test('getConflict parte el id global y pide la comparación', async () => {
		setAnswer('listar_cuentas', []);
		const comparison = {
			id: '42',
			op: 'put',
			local: 'LOCAL',
			server: 'SERVER',
			server_etag: '"srv"',
			server_unavailable: false,
		};
		setAnswer('get_conflict', comparison);

		await enUnAmbito(async (cal) => {
			const traido = await cal.getConflict('google/42');
			expect(traido).toEqual(comparison);
			expect(ultimaLlamada('get_conflict')).toEqual({ accountId: 'google', id: '42' });
		});
	});

	test('getConflict devuelve null si el id no tiene forma global', async () => {
		setAnswer('listar_cuentas', []);
		await enUnAmbito(async (cal) => {
			expect(await cal.getConflict('sin-barra')).toBeNull();
			expect(invocations.some((i) => i.command === 'get_conflict')).toBe(false);
		});
	});

	test('getConflict trata undefined como null (el id ya no está en conflicto)', async () => {
		setAnswer('listar_cuentas', []);
		await enUnAmbito(async (cal) => {
			expect(await cal.getConflict('google/42')).toBeNull();
		});
	});

	test('resolveConflict manda la elección y relee', async () => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', { available: true, calendarios: [], eventos: [], fallos: [] });

		await enUnAmbito(async (cal) => {
			const fallo = await cal.resolveConflict('google/42', 'keep_local');
			expect(fallo).toBeNull();
			expect(ultimaLlamada('resolve_conflict')).toEqual({
				accountId: 'google',
				id: '42',
				choice: 'keep_local',
			});
			// Releyó: volvió a pedir los eventos del almacén.
			expect(invocations.some((i) => i.command === 'store_events')).toBe(true);
		});
	});

	test('resolveConflict de un id sin forma global no intenta nada', async () => {
		setAnswer('listar_cuentas', []);
		await enUnAmbito(async (cal) => {
			const fallo = await cal.resolveConflict('sin-barra', 'take_server');
			expect(fallo).toBe('editor.noSePuede');
			expect(invocations.some((i) => i.command === 'resolve_conflict')).toBe(false);
		});
	});

	test('un fallo al resolver vuelve como texto', async () => {
		setAnswer('listar_cuentas', []);
		setFailure('resolve_conflict', 'sin conexión');
		await enUnAmbito(async (cal) => {
			const fallo = await cal.resolveConflict('google/42', 'take_server');
			expect(fallo).toBe('sin conexión');
		});
	});
});

describe('borrar', () => {
	test('saca el evento de la vista ya y llama a delete_event', async () => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', {
			available: true,
			calendarios: [],
			eventos: [evento('google/42'), evento('google/7')],
			fallos: [],
		});

		await enUnAmbito(async (cal) => {
			await cal.cargar();
			expect(cal.eventos.value).toHaveLength(2);

			const fallo = await cal.deleteEvent(evento('google/42'));
			expect(fallo).toBeNull();
			// Optimista: ya no está, sin esperar a releer.
			expect(cal.eventos.value.map((e) => e.uid)).toEqual(['google/7']);
			expect(ultimaLlamada('delete_event')).toEqual({
				accountId: 'google',
				eventId: '42',
				ifMatch: '',
			});
		});
	});

	test('un evento sin id global no se puede borrar', async () => {
		setAnswer('listar_cuentas', []);

		await enUnAmbito(async (cal) => {
			const fallo = await cal.deleteEvent(evento('sin-barra'));
			expect(fallo).toBe('editor.noSePuede');
			// No se intentó borrar nada.
			expect(invocations.some((i) => i.command === 'delete_event')).toBe(false);
		});
	});

	test('si el borrado falla, el evento vuelve a la vista', async () => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', {
			available: true,
			calendarios: [],
			eventos: [evento('google/42')],
			fallos: [],
		});
		setFailure('delete_event', 'sin conexión');

		await enUnAmbito(async (cal) => {
			await cal.cargar();
			const fallo = await cal.deleteEvent(evento('google/42'));
			expect(fallo).toBe('sin conexión');
			// Se restauró: no se perdió.
			expect(cal.eventos.value.map((e) => e.uid)).toEqual(['google/42']);
		});
	});
});

describe('objetivos: marcar hecho y reubicar (Fase 3)', () => {
	const bloque = (id: number, etag: string | null = 'e1'): CalendarEvent => ({
		...evento(`google/${id}`),
		etag,
	});
	const fecha = (value: string) => ({ value, tzid: null, all_day: false }) as never;

	beforeEach(() => {
		setAnswer('listar_cuentas', []);
		setAnswer('store_events', { available: true, calendarios: [], eventos: [], fallos: [] });
	});

	test('markGoalBlockDone llama put_event con el ETag y la marca en el x_prop', async () => {
		await enUnAmbito(async (cal) => {
			expect(await cal.markGoalBlockDone(bloque(7), true)).toBeNull();
			expect(ultimaLlamada('put_event')).toEqual({
				accountId: 'google',
				calendarId: '1',
				payload: JSON.stringify({ id: 7, x_props: { 'X-VASAK-GOAL-DONE': 'true' } }),
				ifMatch: 'e1',
			});
		});
	});

	test('markGoalBlockDone no escribe sin ETag', async () => {
		await enUnAmbito(async (cal) => {
			expect(await cal.markGoalBlockDone(bloque(7, null), true)).toBe('editor.noSePuede');
			expect(escritos()).toHaveLength(0);
		});
	});

	test('relocateGoalBlocks escribe todos los movimientos y relee una sola vez', async () => {
		await enUnAmbito(async (cal) => {
			const moves = [1, 2].map((id) => ({
				event: bloque(id, `e${id}`),
				start: fecha('20261209T180000Z'),
				end: fecha('20261209T190000Z'),
			}));
			expect(await cal.relocateGoalBlocks(moves)).toBeNull();
			const puts = escritos();
			expect(puts.map((p) => (p.args as { ifMatch: string }).ifMatch)).toEqual(['e1', 'e2']);
			expect(JSON.parse((puts[0].args as { payload: string }).payload)).toEqual({
				id: 1,
				start: moves[0].start,
				end: moves[0].end,
			});
			expect(invocations.filter((i) => i.command === 'store_events')).toHaveLength(1);
			expect(cal.relocando.value).toBe(false);
		});
	});

	test('relocando está arriba mientras escribe y baja al terminar', async () => {
		await enUnAmbito(async (cal) => {
			const move = { event: bloque(1), start: fecha('a'), end: fecha('b') };
			const vistos: boolean[] = [];
			const hecho = cal.relocateGoalBlocks([move]);
			vistos.push(cal.relocando.value);
			await hecho;
			vistos.push(cal.relocando.value);
			expect(vistos).toEqual([true, false]);
		});
	});

	test('un fallo corta el barrido, se devuelve y relocando baja', async () => {
		setFailure('put_event', 'conflicto');
		await enUnAmbito(async (cal) => {
			const moves = [1, 2].map((id) => ({ event: bloque(id), start: fecha('a'), end: fecha('b') }));
			expect(await cal.relocateGoalBlocks(moves)).toContain('conflicto');
			expect(escritos()).toHaveLength(1);
			expect(cal.relocando.value).toBe(false);
		});
	});
});
