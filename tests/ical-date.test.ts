import { describe, expect, test } from 'bun:test';
import {
	allDayToIcal,
	dateTimeToIcal,
	icalDateTimeAmbiguous,
	icalDateTimeToInstant,
	instantToIcalUtc,
	isoToDatePicker,
	isoToDateTimePicker,
	pickerToIcal,
	pickerToIcalWithOrigin,
} from '../src/tools/ical-date';
import { type ImportedEvent, importToFormState } from '../src/tools/ics-import';

const BUENOS_AIRES = 'America/Argentina/Buenos_Aires';
const MADRID = 'Europe/Madrid';

describe('todo el día', () => {
	test('va como DATE, sin zona ni hora', () => {
		expect(allDayToIcal('2026-09-15')).toEqual({
			value: '20260915',
			params: ['VALUE=DATE'],
		});
	});

	test('un día entero es el mismo en cualquier zona: nunca lleva TZID', () => {
		// Es el error que esto existe para no cometer: con hora o con zona, un
		// feriado del 15 cae el 14 para medio mundo.
		const madrid = allDayToIcal('2026-01-01');
		expect(madrid?.params).toEqual(['VALUE=DATE']);
		expect(madrid?.value).toBe('20260101');
	});

	test('una fecha a medio escribir o vacía se rechaza', () => {
		for (const basura of ['', '2026-09', '2026/09/15', 'mañana', '2026-9-5']) {
			expect(allDayToIcal(basura)).toBeNull();
		}
	});
});

describe('con hora', () => {
	test('en una zona con nombre va el reloj de pared crudo con TZID', () => {
		// No se convierte a ningún instante: lo que la persona escribió es lo que
		// se escribe, con su zona pegada.
		expect(dateTimeToIcal('2026-09-15T14:30', MADRID)).toEqual({
			value: '20260915T143000',
			params: ['TZID=Europe/Madrid'],
		});
	});

	test('en UTC va la marca Z y ningún parámetro', () => {
		expect(dateTimeToIcal('2026-09-15T14:30', 'UTC')).toEqual({
			value: '20260915T143000Z',
			params: [],
		});
	});

	test('los segundos, si vienen, se respetan', () => {
		expect(dateTimeToIcal('2026-09-15T14:30:45', MADRID)?.value).toBe('20260915T143045');
	});

	test('un valor que no tiene la forma esperada se rechaza', () => {
		for (const basura of ['', '2026-09-15', '2026-09-15 14:30', 'mañana']) {
			expect(dateTimeToIcal(basura, MADRID)).toBeNull();
		}
	});
});

describe('pickerToIcal elige la forma según todo-el-día', () => {
	test('todo el día usa DATE', () => {
		expect(pickerToIcal('2026-09-15', MADRID, true)).toEqual({
			value: '20260915',
			params: ['VALUE=DATE'],
		});
	});

	test('con hora usa DATE-TIME', () => {
		expect(pickerToIcal('2026-09-15T09:00', MADRID, false)).toEqual({
			value: '20260915T090000',
			params: ['TZID=Europe/Madrid'],
		});
	});
});

describe('ida y vuelta del selector con hora', () => {
	// Lo que sale de un campo, pasado a iCalendar y leído de nuevo, vuelve igual:
	// con TZID el valor es el reloj de pared crudo, así que la vuelta es directa.
	test('el reloj de pared sobrevive el viaje', () => {
		const wall = '2026-09-15T14:30';
		const ical = dateTimeToIcal(wall, MADRID);
		expect(ical).not.toBeNull();
		// Reconstruir el `AAAA-MM-DDTHH:MM` desde el valor crudo.
		const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})/.exec(ical?.value ?? '');
		expect(m).not.toBeNull();
		const devuelto = `${m?.[1]}-${m?.[2]}-${m?.[3]}T${m?.[4]}:${m?.[5]}`;
		expect(devuelto).toBe(wall);
	});
});

describe('abrir el selector desde un instante', () => {
	test('con hora, lee el reloj de pared de la zona de la agenda', () => {
		// 17:30 UTC son las 14:30 en Buenos Aires (−03:00).
		expect(isoToDateTimePicker('2026-09-15T17:30:00Z', BUENOS_AIRES)).toBe('2026-09-15T14:30');
		// Y las 19:30 en Madrid en septiembre (verano, +02:00).
		expect(isoToDateTimePicker('2026-09-15T17:30:00Z', MADRID)).toBe('2026-09-15T19:30');
	});

	test('todo el día se lee en UTC, no en la zona: no se corre de día', () => {
		// El almacén guarda el día entero como la medianoche UTC. En Buenos Aires
		// esa medianoche es el día anterior; leerlo en UTC lo deja en su día.
		expect(isoToDatePicker('2026-09-15T00:00:00Z', true, BUENOS_AIRES)).toBe('2026-09-15');
	});

	test('una hora cercana a la medianoche no cambia de día al leerse en su zona', () => {
		// 02:00 UTC del 15 son las 23:00 del 14 en Buenos Aires.
		expect(isoToDateTimePicker('2026-09-15T02:00:00Z', BUENOS_AIRES)).toBe('2026-09-14T23:00');
	});
});

describe('ida y vuelta de un evento con hora por su zona', () => {
	test('abrir y volver a guardar no corre el evento', () => {
		// Un evento que la agenda muestra en Madrid: se abre el selector con su
		// reloj de pared y, al guardarlo con TZID=Madrid, el valor es ese mismo
		// reloj. El instante sólo lo vuelve a fijar el servidor con la zona.
		const iso = '2026-09-15T17:30:00Z';
		const wall = isoToDateTimePicker(iso, MADRID);
		const ical = dateTimeToIcal(wall, MADRID);
		expect(ical).toEqual({ value: '20260915T193000', params: ['TZID=Europe/Madrid'] });
	});
});

const NEW_YORK = 'America/New_York';

describe('abrir el selector conserva los segundos del instante', () => {
	test('un instante en punto sigue sin segundos: AAAA-MM-DDTHH:MM', () => {
		// Blinda la ida y vuelta de siempre: la inmensa mayoría de los eventos.
		const wall = isoToDateTimePicker('2026-09-15T17:30:00Z', MADRID);
		expect(wall).toBe('2026-09-15T19:30');
		expect(wall).not.toMatch(/:\d{2}:\d{2}$/);
	});

	test('un instante con segundos los escribe: AAAA-MM-DDTHH:MM:SS', () => {
		expect(isoToDateTimePicker('2026-09-15T17:30:45Z', MADRID)).toBe('2026-09-15T19:30:45');
		expect(isoToDateTimePicker('2026-09-15T17:30:45Z', BUENOS_AIRES)).toBe('2026-09-15T14:30:45');
	});

	test('dos instantes que sólo difieren en los segundos ya no abren el mismo reloj', () => {
		const a = isoToDateTimePicker('2024-11-03T05:30:00Z', NEW_YORK);
		const b = isoToDateTimePicker('2024-11-03T05:30:30Z', NEW_YORK);
		expect(a).toBe('2024-11-03T01:30');
		expect(b).toBe('2024-11-03T01:30:30');
		expect(a).not.toBe(b);
	});
});

describe('hora repetida al terminar el horario de verano (America/New_York, 2024-11-03)', () => {
	test('la primera ocurrencia (EDT, −04:00) abre su reloj de pared con segundos', () => {
		expect(isoToDateTimePicker('2024-11-03T05:30:45Z', NEW_YORK)).toBe('2024-11-03T01:30:45');
	});

	test('la segunda ocurrencia (EST, −05:00) lee el mismo reloj: es la ambigüedad del formato', () => {
		expect(isoToDateTimePicker('2024-11-03T06:30:45Z', NEW_YORK)).toBe('2024-11-03T01:30:45');
		expect(isoToDateTimePicker('2024-11-03T06:30:45Z', NEW_YORK)).toBe(
			isoToDateTimePicker('2024-11-03T05:30:45Z', NEW_YORK)
		);
	});

	test('la primera ocurrencia en punto no lleva segundos', () => {
		expect(isoToDateTimePicker('2024-11-03T05:30:00Z', NEW_YORK)).toBe('2024-11-03T01:30');
	});
});

describe('ida y vuelta con segundos en la hora repetida', () => {
	test('los segundos llegan al VALUE de iCalendar y el reloj vuelve igual', () => {
		const wall = isoToDateTimePicker('2024-11-03T05:30:45Z', NEW_YORK);
		const ical = dateTimeToIcal(wall, NEW_YORK);
		expect(ical).toEqual({ value: '20241103T013045', params: ['TZID=America/New_York'] });
		const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(ical?.value ?? '');
		expect(m).not.toBeNull();
		const devuelto = `${m?.[1]}-${m?.[2]}-${m?.[3]}T${m?.[4]}:${m?.[5]}:${m?.[6]}`;
		expect(devuelto).toBe(wall);
	});

	test('una hora en punto sigue guardándose con 00 de segundos', () => {
		const wall = isoToDateTimePicker('2024-11-03T05:30:00Z', NEW_YORK);
		expect(dateTimeToIcal(wall, NEW_YORK)?.value).toBe('20241103T013000');
	});
});

describe('importar un .ics prellena el formulario con los segundos', () => {
	const base: ImportedEvent = {
		uid: 'dst-1',
		title: 'Cierre de horario de verano',
		start: '2024-11-03T05:30:45Z',
		end: '2024-11-03T06:30:30Z',
		all_day: false,
		location: '',
		description: '',
		zone: NEW_YORK,
	};

	test('el comienzo en la hora repetida conserva el reloj de pared y los segundos', () => {
		const state = importToFormState(base, NEW_YORK, 'cal');
		expect(state.start).toBe('2024-11-03T01:30:45');
		expect(state.end).toBe('2024-11-03T01:30:30');
	});

	test('un evento en punto se prellena sin segundos', () => {
		const state = importToFormState(
			{ ...base, start: '2024-11-03T05:30:00Z', end: '2024-11-03T06:00:00Z' },
			NEW_YORK,
			'cal'
		);
		expect(state.start).toBe('2024-11-03T01:30');
		expect(state.end).toBe('2024-11-03T01:00');
	});
});

describe('los segundos se leen en la zona, no en UTC', () => {
	test('guarda contra leer los segundos de UTC: Monrovia tenía −00:44:30 en 1970', () => {
		// Hasta 1972 Monrovia corría un desplazamiento de segundos enteros: a las
		// 00:44:30Z el reloj de pared marca 00:00:00. Leer el segundo de UTC daría
		// «00:00:30», un reloj que nunca existió.
		expect(isoToDateTimePicker('1970-01-01T00:44:30Z', 'Africa/Monrovia')).toBe('1970-01-01T00:00');
	});
});

describe('icalDateTimeToInstant resuelve el instante con sus segundos', () => {
	test('los segundos se conservan: dos relojes del mismo minuto ya no son el mismo instante', () => {
		const a = icalDateTimeToInstant({ value: '20261101T013000', params: ['TZID=America/New_York'] });
		const b = icalDateTimeToInstant({ value: '20261101T013030', params: ['TZID=America/New_York'] });
		// primera ocurrencia: 01:30 EDT = 05:30Z
		expect(a?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
		expect(b?.toISOString()).toBe('2026-11-01T05:30:30.000Z');
	});

	test('un valor en UTC se lee como tal', () => {
		const d = icalDateTimeToInstant({ value: '20261101T063030Z', params: [] });
		expect(d?.toISOString()).toBe('2026-11-01T06:30:30.000Z');
	});

	test('una fecha de todo el día no es un instante', () => {
		expect(icalDateTimeToInstant({ value: '20261101', params: ['VALUE=DATE'] })).toBeNull();
	});
});

describe('icalDateTimeAmbiguous detecta la hora que se repite', () => {
	test('Nueva York en la vuelta del horario de verano es ambigua', () => {
		expect(
			icalDateTimeAmbiguous({ value: '20261101T013000', params: ['TZID=America/New_York'] })
		).toBe(true);
	});

	test('Madrid en su vuelta es ambigua', () => {
		expect(
			icalDateTimeAmbiguous({ value: '20261025T023000', params: ['TZID=Europe/Madrid'] })
		).toBe(true);
	});

	test('un día común no es ambiguo', () => {
		expect(
			icalDateTimeAmbiguous({ value: '20260915T103000', params: ['TZID=Europe/Madrid'] })
		).toBe(false);
	});

	test('un valor en UTC no es ambiguo', () => {
		expect(icalDateTimeAmbiguous({ value: '20261101T013000Z', params: [] })).toBe(false);
	});

	test('una fecha de todo el día no es ambigua', () => {
		expect(icalDateTimeAmbiguous({ value: '20261101', params: ['VALUE=DATE'] })).toBe(false);
	});
});

describe('instantToIcalUtc', () => {
	test('escribe el instante exacto en UTC con la Z', () => {
		expect(instantToIcalUtc('2026-11-01T06:30:30Z')).toEqual({
			value: '20261101T063030Z',
			params: [],
		});
	});

	test('un instante con desplazamiento se pasa a UTC', () => {
		expect(instantToIcalUtc('2026-11-01T01:30:00-05:00')).toEqual({
			value: '20261101T063000Z',
			params: [],
		});
	});

	test('una fecha inválida da null', () => {
		expect(instantToIcalUtc('no es una fecha')).toBeNull();
		expect(instantToIcalUtc('')).toBeNull();
	});
});

describe('pickerToIcalWithOrigin', () => {
	const NY = 'America/New_York';

	test('en la hora ambigua con un origen que calza emite el instante exacto en UTC', () => {
		expect(pickerToIcalWithOrigin('2026-11-01T01:30', NY, false, '2026-11-01T05:30:00Z')).toEqual({
			value: '20261101T053000Z',
			params: [],
		});
		// La segunda ocurrencia (EST) también se conserva, no colapsa a la primera.
		expect(pickerToIcalWithOrigin('2026-11-01T01:30', NY, false, '2026-11-01T06:30:00Z')).toEqual({
			value: '20261101T063000Z',
			params: [],
		});
	});

	test('un campo reescrito que ya no calza con el origen cae al reloj de pared', () => {
		const value = '2026-11-01T01:45';
		expect(pickerToIcalWithOrigin(value, NY, false, '2026-11-01T05:30:00Z')).toEqual(
			pickerToIcal(value, NY, false)
		);
	});

	test('sin origen devuelve lo mismo que pickerToIcal', () => {
		const value = '2026-11-01T01:30';
		expect(pickerToIcalWithOrigin(value, NY, false, null)).toEqual(pickerToIcal(value, NY, false));
	});

	test('una hora no ambigua devuelve lo mismo que pickerToIcal aunque haya origen', () => {
		const value = '2026-11-01T09:00';
		expect(pickerToIcalWithOrigin(value, NY, false, '2026-11-01T14:00:00Z')).toEqual(
			pickerToIcal(value, NY, false)
		);
	});

	test('todo el día devuelve lo mismo que pickerToIcal', () => {
		expect(pickerToIcalWithOrigin('2026-11-01', NY, true, '2026-11-01T05:30:00Z')).toEqual(
			pickerToIcal('2026-11-01', NY, true)
		);
	});
});
