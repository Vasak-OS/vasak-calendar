import { describe, expect, test } from 'bun:test';
import { destinoDeImport, type ImportedEvent, importToFormState } from '../src/tools/ics-import';

function imported(overrides: Partial<ImportedEvent> = {}): ImportedEvent {
	return {
		uid: 'u1',
		title: 'Reunión',
		start: '2026-09-15T14:00:00+00:00',
		end: '2026-09-15T15:30:00+00:00',
		all_day: false,
		location: 'Sala 2',
		description: 'Traer el informe',
		zone: 'Europe/Madrid',
		...overrides,
	};
}

describe('importToFormState', () => {
	test('el título del archivo es el resumen del alta', () => {
		expect(importToFormState(imported(), 'UTC', 'google/1').summary).toBe('Reunión');
	});

	test('el alta arranca en el calendario por omisión', () => {
		expect(importToFormState(imported(), 'UTC', 'google/7').calendar).toBe('google/7');
	});

	test('un evento con hora se muestra con fecha y hora en la zona de la agenda', () => {
		const form = importToFormState(imported(), 'UTC', 'google/1');
		expect(form.allDay).toBe(false);
		expect(form.start).toBe('2026-09-15T14:00');
		expect(form.end).toBe('2026-09-15T15:30');
	});

	test('la hora se lee en la zona que se pasa, no en UTC', () => {
		const form = importToFormState(imported(), 'America/Argentina/Buenos_Aires', 'google/1');
		expect(form.start).toBe('2026-09-15T11:00');
		expect(form.end).toBe('2026-09-15T12:30');
	});

	test('un evento de día completo se muestra sólo con la fecha', () => {
		const form = importToFormState(
			imported({
				all_day: true,
				start: '2026-09-15T00:00:00+00:00',
				end: '2026-09-16T00:00:00+00:00',
			}),
			'America/Argentina/Buenos_Aires',
			'google/1'
		);
		expect(form.allDay).toBe(true);
		// Un día entero no se corre por la zona: sigue siendo el 15 y el 16.
		expect(form.start).toBe('2026-09-15');
		expect(form.end).toBe('2026-09-16');
	});

	test('sin fin el fin arranca igual al comienzo', () => {
		const conHora = importToFormState(imported({ end: '' }), 'UTC', 'google/1');
		expect(conHora.end).toBe(conHora.start);
		expect(conHora.end).toBe('2026-09-15T14:00');

		const diaCompleto = importToFormState(
			imported({ all_day: true, start: '2026-09-15T00:00:00+00:00', end: '' }),
			'UTC',
			'google/1'
		);
		expect(diaCompleto.end).toBe('2026-09-15');
	});

	test('un evento con hora guarda los instantes exactos como origen de la ocurrencia', () => {
		const ev = imported({
			start: '2026-11-01T05:30:00Z',
			end: '2026-11-01T06:30:30Z',
			zone: 'America/New_York',
		});
		const form = importToFormState(ev, 'America/New_York', 'google/1');
		expect(form.startInstant).toBe(ev.start);
		expect(form.endInstant).toBe(ev.end);
	});

	test('sin fin el origen del fin es el del comienzo', () => {
		const ev = imported({ end: '' });
		const form = importToFormState(ev, 'UTC', 'google/1');
		expect(form.startInstant).toBe(ev.start);
		expect(form.endInstant).toBe(ev.start);
	});

	test('un evento de todo el día no lleva instantes de origen', () => {
		const form = importToFormState(
			imported({ all_day: true, start: '2026-09-15T00:00:00+00:00', end: '2026-09-16T00:00:00+00:00' }),
			'UTC',
			'google/1'
		);
		expect(form.startInstant).toBeNull();
		expect(form.endInstant).toBeNull();
	});

	test('lugar y descripción pasan tal cual y no se inventan categorías', () => {
		const form = importToFormState(imported(), 'UTC', 'google/1');
		expect(form.location).toBe('Sala 2');
		expect(form.description).toBe('Traer el informe');
		expect(form.categories).toBe('');
	});
});

describe('destinoDeImport', () => {
	test('con un diálogo abierto el import espera en la cola y no lo pisa', () => {
		expect(destinoDeImport(true)).toBe('encolar');
	});

	test('sin diálogo abierto el import se abre enseguida', () => {
		expect(destinoDeImport(false)).toBe('abrir');
	});
});
