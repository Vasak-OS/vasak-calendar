import { describe, expect, test } from 'bun:test';
import {
	buildCreate,
	buildEdit,
	buildGoalDone,
	type EventFormState,
	parseCategories,
	splitGlobalId,
} from '../src/tools/event-form';
import { isoToDateTimePicker } from '../src/tools/ical-date';

const MADRID = 'Europe/Madrid';
const NEW_YORK = 'America/New_York';

function form(overrides: Partial<EventFormState> = {}): EventFormState {
	return {
		summary: 'Reunión',
		calendar: 'google/1',
		allDay: false,
		start: '2026-09-15T09:00',
		end: '2026-09-15T10:00',
		location: '',
		description: '',
		categories: '',
		...overrides,
	};
}

describe('splitGlobalId', () => {
	test('parte por la primera barra: cuenta y número local', () => {
		expect(splitGlobalId('google/42')).toEqual({ accountId: 'google', localId: '42' });
	});

	test('la cuenta nunca tiene barra; el número es lo que queda detrás', () => {
		// Si algún día un número llevara barra, igual se parte por la primera: la
		// cuenta es lo de adelante.
		expect(splitGlobalId('cuenta/7')).toEqual({ accountId: 'cuenta', localId: '7' });
	});

	test('sin las dos partes se rechaza', () => {
		for (const basura of ['', '42', 'google/', '/42', 'google']) {
			expect(splitGlobalId(basura)).toBeNull();
		}
	});
});

describe('parseCategories', () => {
	test('parte por coma y recorta cada categoría', () => {
		expect(parseCategories('Trabajo,  Casa ')).toEqual(['Trabajo', 'Casa']);
	});

	test('descarta las vacías y las de sólo espacios', () => {
		expect(parseCategories('a, ,b , ')).toEqual(['a', 'b']);
	});

	test('texto vacío es una lista vacía', () => {
		expect(parseCategories('')).toEqual([]);
		expect(parseCategories('  ,  ')).toEqual([]);
	});

	test('una sola categoría es una lista de uno', () => {
		expect(parseCategories('x')).toEqual(['x']);
	});

	test('un nombre con espacios internos se conserva como un solo elemento', () => {
		// El diálogo carga las categorías con join(', '): ida y vuelta sin romperlas.
		const cargado = ['Sin categoría', 'Trabajo'].join(', ');
		expect(parseCategories(cargado)).toEqual(['Sin categoría', 'Trabajo']);
	});
});

describe('buildCreate', () => {
	test('arma el parche con título, comienzo y fin, sin id', () => {
		const result = buildCreate(form(), MADRID);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.accountId).toBe('google');
		expect(result.calendarId).toBe('1');
		expect(result.patch).toEqual({
			summary: 'Reunión',
			start: { value: '20260915T090000', params: ['TZID=Europe/Madrid'] },
			end: { value: '20260915T100000', params: ['TZID=Europe/Madrid'] },
			categories: [],
		});
		// Crear no lleva id.
		expect('id' in result.patch).toBe(false);
	});

	test('la ubicación y la descripción van sólo si se escribieron', () => {
		const result = buildCreate(form({ location: '  Sala 2  ', description: 'Traer notas' }), MADRID);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.patch.location).toBe('Sala 2');
		expect(result.patch.description).toBe('Traer notas');
	});

	test('en blanco no se mandan: un evento nuevo no nace con campos vacíos', () => {
		const result = buildCreate(form({ location: '   ', description: '' }), MADRID);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect('location' in result.patch).toBe(false);
		expect('description' in result.patch).toBe(false);
	});

	test('todo el día usa fechas DATE y recorta el título', () => {
		const result = buildCreate(
			form({ summary: '  Feriado  ', allDay: true, start: '2026-09-15', end: '2026-09-15' }),
			MADRID
		);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.patch.summary).toBe('Feriado');
		expect(result.patch.start).toEqual({ value: '20260915', params: ['VALUE=DATE'] });
	});

	test('sin título no se puede guardar', () => {
		const result = buildCreate(form({ summary: '   ' }), MADRID);
		expect(result).toEqual({ ok: false, error: 'editor.faltaTitulo' });
	});

	test('sin calendario válido no se puede guardar', () => {
		const result = buildCreate(form({ calendar: '' }), MADRID);
		expect(result).toEqual({ ok: false, error: 'editor.faltaCalendario' });
	});

	test('una fecha a medio escribir se rechaza', () => {
		const result = buildCreate(form({ start: '2026-09-15' }), MADRID);
		expect(result).toEqual({ ok: false, error: 'editor.fechaInvalida' });
	});

	test('el fin antes del comienzo se rechaza', () => {
		const result = buildCreate(form({ start: '2026-09-15T10:00', end: '2026-09-15T09:00' }), MADRID);
		expect(result).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('con hora, un fin igual al comienzo no sirve', () => {
		const result = buildCreate(form({ start: '2026-09-15T09:00', end: '2026-09-15T09:00' }), MADRID);
		expect(result).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('todo el día de un solo día sí sirve (fin igual al comienzo)', () => {
		const result = buildCreate(
			form({ allDay: true, start: '2026-09-15', end: '2026-09-15' }),
			MADRID
		);
		expect(result.ok).toBe(true);
	});
});

describe('categorías en el parche', () => {
	test('crear manda las categorías escritas como lista', () => {
		const result = buildCreate(form({ categories: 'Trabajo, Casa' }), MADRID);
		expect(result.ok && result.patch.categories).toEqual(['Trabajo', 'Casa']);
	});

	test('crear con categorías vacías manda una lista vacía', () => {
		const result = buildCreate(form({ categories: '' }), MADRID);
		expect(result.ok && result.patch.categories).toEqual([]);
	});

	test('editar manda las categorías y el id', () => {
		const result = buildEdit(form({ categories: 'Trabajo' }), MADRID, 'google/42');
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.patch.categories).toEqual(['Trabajo']);
		expect(result.patch.id).toBe(42);
	});

	test('editar con el campo vacío manda una lista vacía: así se borran', () => {
		const result = buildEdit(form({ categories: '' }), MADRID, 'google/42');
		expect(result.ok && result.patch.categories).toEqual([]);
	});
});

describe('buildEdit', () => {
	test('el parche lleva el id local del evento, como número', () => {
		const result = buildEdit(form(), MADRID, 'google/42');
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		// La cuenta y el calendario salen del calendario del evento, no del id.
		expect(result.accountId).toBe('google');
		expect(result.calendarId).toBe('1');
		expect(result.patch.id).toBe(42);
		expect(result.patch.summary).toBe('Reunión');
		expect(result.patch.start).toEqual({
			value: '20260915T090000',
			params: ['TZID=Europe/Madrid'],
		});
	});

	test('la ubicación y la descripción en blanco no se mandan: no se pisa lo que la vista no cargó', () => {
		const result = buildEdit(form({ location: '', description: '' }), MADRID, 'google/42');
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect('location' in result.patch).toBe(false);
		expect('description' in result.patch).toBe(false);
	});

	test('la ubicación y la descripción escritas sí van, recortadas', () => {
		const result = buildEdit(
			form({ location: '  Sala 2  ', description: 'Notas' }),
			MADRID,
			'google/42'
		);
		expect(result.ok).toBe(true);
		if (!result.ok) {
			return;
		}
		expect(result.patch.location).toBe('Sala 2');
		expect(result.patch.description).toBe('Notas');
	});

	test('un id de evento sin la forma cuenta/número no se puede editar', () => {
		for (const basura of ['', 'sin-barra', 'google/', 'google/abc', 'google/0', 'google/-3']) {
			expect(buildEdit(form(), MADRID, basura)).toEqual({ ok: false, error: 'editor.noSePuede' });
		}
	});

	test('sin calendario válido se avisa antes de mirar el id', () => {
		expect(buildEdit(form({ calendar: '' }), MADRID, 'google/42')).toEqual({
			ok: false,
			error: 'editor.faltaCalendario',
		});
	});

	test('arrastra las mismas validaciones de fecha y título que crear', () => {
		expect(buildEdit(form({ summary: '  ' }), MADRID, 'google/42')).toEqual({
			ok: false,
			error: 'editor.faltaTitulo',
		});
		expect(
			buildEdit(form({ start: '2026-09-15T10:00', end: '2026-09-15T09:00' }), MADRID, 'google/42')
		).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});
});

describe('buildGoalDone', () => {
	const e = { uid: 'google/42', calendar: 'google/1' };

	test('marcar hecho escribe X-VASAK-GOAL-DONE en true sin tocar nada más', () => {
		expect(buildGoalDone(e, true)).toEqual({
			accountId: 'google',
			calendarId: '1',
			patch: { id: 42, x_props: { 'X-VASAK-GOAL-DONE': 'true' } },
		});
	});

	test('desmarcar escribe false, no borra la propiedad', () => {
		expect(buildGoalDone(e, false)?.patch.x_props).toEqual({ 'X-VASAK-GOAL-DONE': 'false' });
	});

	test('sin id local válido no arma nada', () => {
		expect(buildGoalDone({ uid: 'google/abc', calendar: 'google/1' }, true)).toBeNull();
		expect(buildGoalDone({ uid: 'sin-barra', calendar: 'google/1' }, true)).toBeNull();
		expect(buildGoalDone({ uid: 'google/42', calendar: 'roto' }, true)).toBeNull();
	});
});

describe('rango de un evento al terminar el horario de verano', () => {
	// El 2026-11-01 en Nueva York la hora 01:00–01:59 ocurre dos veces. El almacén
	// resuelve por la primera ocurrencia: 01:30 y 01:30:30 caen en el mismo minuto.
	const REPETIDA = { start: '2026-11-01T01:30', end: '2026-11-01T01:30:30' };

	test('se rechaza al crear un rango que el almacén colapsaría en el mismo instante', () => {
		expect(buildCreate(form(REPETIDA), NEW_YORK)).toEqual({
			ok: false,
			error: 'editor.rangoInvalido',
		});
	});

	test('se rechaza al editar un rango que el almacén colapsaría en el mismo instante', () => {
		expect(buildEdit(form(REPETIDA), NEW_YORK, 'google/42')).toEqual({
			ok: false,
			error: 'editor.rangoInvalido',
		});
	});

	test('un intervalo real de una hora que abarca la vuelta se acepta', () => {
		const result = buildCreate(
			form({ start: '2026-11-01T01:00', end: '2026-11-01T03:00' }),
			NEW_YORK
		);
		expect(result.ok).toBe(true);
	});

	test('el mismo minuto ambiguo se rechaza aunque el fin venga después por segundos', () => {
		expect(
			buildCreate(form({ start: '2026-11-01T01:30:45', end: '2026-11-01T01:30:30' }), NEW_YORK)
		).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('un intervalo sub-minuto que no es ambiguo se acepta', () => {
		const result = buildCreate(
			form({ start: '2026-09-15T10:30:15', end: '2026-09-15T10:30:45' }),
			MADRID
		);
		expect(result.ok).toBe(true);
	});

	test('un intervalo sub-minuto no ambiguo invertido se rechaza', () => {
		expect(
			buildCreate(form({ start: '2026-09-15T10:30:45', end: '2026-09-15T10:30:15' }), MADRID)
		).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('con el origen del import se guarda la duración real en UTC en la hora repetida', () => {
		const origen = {
			...REPETIDA,
			startInstant: '2026-11-01T05:30:00Z',
			endInstant: '2026-11-01T06:30:30Z',
		};
		const result = buildCreate(form(origen), NEW_YORK);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.patch.start).toEqual({ value: '20261101T053000Z', params: [] });
			expect(result.patch.end).toEqual({ value: '20261101T063030Z', params: [] });
		}
	});

	test('editar sin tocar las fechas conserva la ocurrencia exacta en la hora repetida', () => {
		const result = buildEdit(
			form({
				...REPETIDA,
				startInstant: '2026-11-01T05:30:00Z',
				endInstant: '2026-11-01T06:30:30Z',
			}),
			NEW_YORK,
			'google/42'
		);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.patch.start).toEqual({ value: '20261101T053000Z', params: [] });
			expect(result.patch.end).toEqual({ value: '20261101T063030Z', params: [] });
		}
	});

	test('sin origen la hora repetida se sigue rechazando', () => {
		expect(buildCreate(form({ ...REPETIDA, startInstant: null, endInstant: null }), NEW_YORK)).toEqual({
			ok: false,
			error: 'editor.rangoInvalido',
		});
	});

	test('un par mezclado con el comienzo conservado y el fin ambiguo reescrito se rechaza', () => {
		const result = buildCreate(
			form({
				start: isoToDateTimePicker('2026-11-01T05:30:00Z', NEW_YORK),
				end: '2026-11-01T01:30:30',
				startInstant: '2026-11-01T05:30:00Z',
				endInstant: null,
			}),
			NEW_YORK
		);
		expect(result).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('un par mezclado con los extremos en minutos distintos de la hora repetida se rechaza', () => {
		// Madrid, vuelta 2026-10-25: la hora 02:00-03:00 ocurre dos veces. El comienzo
		// es la segunda 02:30 (CET) y el fin 02:45 es un reloj ambiguo sin origen.
		const result = buildCreate(
			form({
				start: isoToDateTimePicker('2026-10-25T01:30:00Z', MADRID),
				end: '2026-10-25T02:45',
				startInstant: '2026-10-25T01:30:00Z',
				endInstant: null,
			}),
			MADRID
		);
		expect(result).toEqual({ ok: false, error: 'editor.rangoInvalido' });
	});

	test('el mismo comienzo con un fin real conservado en otro minuto se acepta', () => {
		const result = buildCreate(
			form({
				start: isoToDateTimePicker('2026-11-01T05:30:00Z', NEW_YORK),
				end: isoToDateTimePicker('2026-11-01T06:30:30Z', NEW_YORK),
				startInstant: '2026-11-01T05:30:00Z',
				endInstant: '2026-11-01T06:30:30Z',
			}),
			NEW_YORK
		);
		expect(result.ok).toBe(true);
	});

	test('un intervalo sub-minuto en UTC se acepta', () => {
		const result = buildCreate(
			form({ start: '2026-09-15T09:00:10', end: '2026-09-15T09:00:50' }),
			'UTC'
		);
		expect(result.ok).toBe(true);
	});

	test('un evento común en Nueva York se acepta', () => {
		const result = buildCreate(
			form({ start: '2026-09-15T09:00', end: '2026-09-15T10:00' }),
			NEW_YORK
		);
		expect(result.ok).toBe(true);
	});
});
