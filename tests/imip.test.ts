/**
 * iMIP (RFC 6047): leer una invitación que llegó por correo y armar la
 * respuesta. Las fixtures `.ics` están en `tests/fixtures/imip/` y llevan CRLF,
 * como los adjuntos reales. Lo que se cuida es lo que ve quien usa el sistema:
 * la invitación se muestra bien, lo ilegible no se muestra como invitación
 * (nunca roto) y la respuesta se parece a la que espera el organizador.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildReply, parseImip } from '../src/tools/imip';

function fixture(nombre: string): string {
	return readFileSync(new URL(`./fixtures/imip/${nombre}`, import.meta.url), 'utf8');
}

const AHORA = new Date(Date.UTC(2026, 11, 2, 10, 30, 0));

/** Las líneas lógicas del texto: sin el CRLF de cierre y con los pliegues juntos. */
function lineas(texto: string): string[] {
	return texto
		.replace(/\r\n[ \t]/g, '')
		.split('\r\n')
		.filter((l) => l !== '');
}

describe('parseImip: un REQUEST bien formado', () => {
	const msg = parseImip(fixture('request.ics'));

	test('se reconoce como REQUEST y no está cancelado', () => {
		expect(msg?.method).toBe('REQUEST');
		expect(msg?.event.cancelled).toBe(false);
	});

	test('saca el UID y el SEQUENCE como entero', () => {
		expect(msg?.event.uid).toBe('evento-123@ejemplo.com');
		expect(msg?.event.sequence).toBe(2);
	});

	test('las fechas con zona salen legibles', () => {
		expect(msg?.event.start).toBe('2026-12-15 15:00 (America/Argentina/Buenos_Aires)');
		expect(msg?.event.end).toBe('2026-12-15 16:00 (America/Argentina/Buenos_Aires)');
	});

	test('las fechas en UTC llevan la marca UTC', () => {
		expect(parseImip(fixture('cancel.ics'))?.event.start).toBe('2026-12-15 15:00 UTC');
	});

	test('título, lugar y descripción salen sin escapes', () => {
		expect(msg?.event.summary).toBe('Planificación, Q1; revisión');
		expect(msg?.event.location).toBe('Sala 3\nPiso 2');
		expect(msg?.event.description).toBe('Ruta C:\\temp, agenda;\nPunto 1');
	});

	test('el organizador pierde el mailto (sin mirar mayúsculas) y las comillas del CN', () => {
		expect(msg?.event.organizer?.email).toBe('Ana@Ejemplo.com');
		expect(msg?.event.organizer?.name).toBe('Ana, la Jefa');
	});

	test('los asistentes salen en orden, con nombre, estado, rol y RSVP', () => {
		expect(msg?.event.attendees).toEqual([
			{
				name: 'Juan Pérez',
				email: 'juan@x.com',
				status: 'needs-action',
				role: 'REQ-PARTICIPANT',
				rsvp: true,
			},
			{
				name: 'Luz',
				email: 'luz@x.com',
				status: 'accepted',
				role: 'OPT-PARTICIPANT',
				rsvp: false,
			},
			{ name: '', email: 'sin-params@x.com', status: '', role: '', rsvp: false },
		]);
	});

	test('sin RECURRENCE-ID no hay repetición señalada', () => {
		expect(msg?.event.recurrenceId).toBe('');
	});
});

describe('parseImip: SEQUENCE ausente o raro vale 0', () => {
	test('sin SEQUENCE', () => {
		expect(parseImip(fixture('publish.ics'))?.event.sequence).toBe(0);
	});

	test('con texto que no es un número', () => {
		const raw = fixture('publish.ics').replace('UID:pub-1', 'UID:pub-1\r\nSEQUENCE:abc');
		expect(parseImip(raw)?.event.sequence).toBe(0);
	});

	test('con un número negativo', () => {
		const raw = fixture('publish.ics').replace('UID:pub-1', 'UID:pub-1\r\nSEQUENCE:-4');
		expect(parseImip(raw)?.event.sequence).toBe(0);
	});
});

describe('parseImip: cancelaciones', () => {
	test('METHOD:CANCEL marca el evento como cancelado', () => {
		const msg = parseImip(fixture('cancel.ics'));
		expect(msg?.method).toBe('CANCEL');
		expect(msg?.event.cancelled).toBe(true);
		expect(msg?.event.sequence).toBe(3);
	});

	test('STATUS:CANCELLED dentro de un REQUEST también lo cancela', () => {
		const msg = parseImip(fixture('request-cancelado.ics'));
		expect(msg?.method).toBe('REQUEST');
		expect(msg?.event.cancelled).toBe(true);
	});

	test('una fecha de todo el día sale sólo como fecha', () => {
		expect(parseImip(fixture('request-cancelado.ics'))?.event.start).toBe('2026-12-15');
	});
});

describe('parseImip: otros métodos', () => {
	test('REPLY y PUBLISH se leen con su método', () => {
		expect(parseImip(fixture('reply.ics'))?.method).toBe('REPLY');
		expect(parseImip(fixture('publish.ics'))?.method).toBe('PUBLISH');
	});

	test('un asistente que ya contestó conserva su estado', () => {
		expect(parseImip(fixture('reply.ics'))?.event.attendees[0].status).toBe('accepted');
	});

	test('el método se acepta sin importar mayúsculas', () => {
		const raw = fixture('publish.ics').replace('METHOD:PUBLISH', 'METHOD:publish');
		expect(parseImip(raw)?.method).toBe('PUBLISH');
	});
});

describe('parseImip: RECURRENCE-ID', () => {
	test('señala la repetición, legible', () => {
		const msg = parseImip(fixture('recurrence-id.ics'));
		expect(msg?.event.recurrenceId).toBe('2026-12-22 15:00 (America/Argentina/Buenos_Aires)');
		expect(msg?.event.sequence).toBe(1);
	});
});

describe('parseImip: sólo el primer VEVENT, sin filtraciones', () => {
	test('un VALARM anidado no pisa las propiedades del evento', () => {
		const msg = parseImip(fixture('con-valarm.ics'));
		expect(msg?.event.summary).toBe('Evento real');
		expect(msg?.event.description).toBe('');
		expect(msg?.event.location).toBe('Oficina');
	});

	test('un asistente dentro del VALARM no cuenta como asistente', () => {
		const emails = parseImip(fixture('con-valarm.ics'))?.event.attendees.map((a) => a.email);
		expect(emails).toEqual(['juan@x.com']);
	});

	test('un segundo VEVENT no se mezcla con el primero', () => {
		const msg = parseImip(fixture('dos-vevents.ics'));
		expect(msg?.event.summary).toBe('Serie');
		expect(msg?.event.recurrenceId).toBe('');
		expect(msg?.event.attendees.map((a) => a.email)).toEqual(['juan@x.com']);
	});
});

describe('parseImip: líneas plegadas', () => {
	test('se juntan antes de leer, con espacio o con tabulación', () => {
		const msg = parseImip(fixture('plegado.ics'));
		expect(msg?.event.summary).toBe('Un título muy largo que viene partido');
		expect(msg?.event.description).toBe('Primera parte, segunda parte');
		expect(msg?.event.attendees[0].email).toBe('juan@x.com');
	});
});

describe('parseImip: lo ilegible no es una invitación (nunca roto)', () => {
	test('texto que no es un VCALENDAR', () => {
		expect(parseImip(fixture('malformado.ics'))).toBeNull();
	});

	test('texto vacío', () => {
		expect(parseImip('')).toBeNull();
	});

	test('un VCALENDAR sin METHOD', () => {
		expect(parseImip(fixture('sin-method.ics'))).toBeNull();
	});

	test('un METHOD desconocido', () => {
		expect(parseImip(fixture('method-desconocido.ics'))).toBeNull();
	});

	test('un VCALENDAR sin VEVENT', () => {
		expect(parseImip(fixture('sin-vevent.ics'))).toBeNull();
	});

	test('un VEVENT sin cerrar no rompe', () => {
		const raw = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:x\r\n';
		expect(() => parseImip(raw)).not.toThrow();
	});
});

describe('buildReply: la respuesta a un REQUEST', () => {
	const respuesta = buildReply(fixture('request.ics'), 'accepted', ['juan@x.com'], AHORA);

	test('es un VCALENDAR con METHOD:REPLY y un VEVENT, y termina en CRLF', () => {
		expect(respuesta).not.toBeNull();
		const ls = lineas(respuesta ?? '');
		expect(ls[0]).toBe('BEGIN:VCALENDAR');
		expect(ls).toContain('METHOD:REPLY');
		expect(ls).toContain('BEGIN:VEVENT');
		expect(ls.at(-1)).toBe('END:VCALENDAR');
		expect(respuesta?.endsWith('\r\n')).toBe(true);
	});

	test('echa el UID igual al de la invitación', () => {
		expect(lineas(respuesta ?? '')).toContain('UID:evento-123@ejemplo.com');
	});

	test('echa el ORGANIZER tal cual, con sus parámetros', () => {
		expect(lineas(respuesta ?? '')).toContain('ORGANIZER;CN="Ana, la Jefa":MAILTO:Ana@Ejemplo.com');
	});

	test('lleva un solo ATTENDEE: el de la persona, con el PARTSTAT elegido y sin su RSVP viejo', () => {
		const attendees = lineas(respuesta ?? '').filter((l) => l.startsWith('ATTENDEE'));
		expect(attendees).toHaveLength(1);
		expect(attendees[0]).toContain(':mailto:juan@x.com');
		expect(attendees[0]).toContain('PARTSTAT=ACCEPTED');
		expect(attendees[0]).not.toContain('NEEDS-ACTION');
		expect(attendees[0]).not.toContain('RSVP');
		expect(attendees[0]).toContain('CN=Juan Pérez');
	});

	test('el SEQUENCE es el de la invitación', () => {
		expect(lineas(respuesta ?? '')).toContain('SEQUENCE:2');
	});

	test('el DTSTAMP sale de now, en UTC', () => {
		expect(lineas(respuesta ?? '')).toContain('DTSTAMP:20261202T103000Z');
	});

	test('avisa que se procesó bien', () => {
		expect(lineas(respuesta ?? '')).toContain('REQUEST-STATUS:2.0;Success');
	});

	test('la respuesta se vuelve a leer como REPLY con el estado nuevo', () => {
		const releida = parseImip(respuesta ?? '');
		expect(releida?.method).toBe('REPLY');
		expect(releida?.event.uid).toBe('evento-123@ejemplo.com');
		expect(releida?.event.attendees).toHaveLength(1);
		expect(releida?.event.attendees[0].status).toBe('accepted');
	});
});

describe('buildReply: el PARTSTAT sigue la respuesta elegida', () => {
	test.each([
		['accepted', 'PARTSTAT=ACCEPTED'],
		['declined', 'PARTSTAT=DECLINED'],
		['tentative', 'PARTSTAT=TENTATIVE'],
	] as const)('%s → %s', (partstat, esperado) => {
		const r = buildReply(fixture('request.ics'), partstat, ['juan@x.com'], AHORA) ?? '';
		const attendee = lineas(r).find((l) => l.startsWith('ATTENDEE')) ?? '';
		expect(attendee).toContain(esperado);
		expect(attendee.match(/PARTSTAT=/g)).toHaveLength(1);
	});
});

describe('buildReply: encontrar a la persona entre los asistentes', () => {
	test('no distingue mayúsculas', () => {
		const r = buildReply(fixture('request.ics'), 'accepted', ['JUAN@X.COM'], AHORA);
		expect(r).not.toBeNull();
	});

	test('con varias direcciones propias, alcanza con que una figure', () => {
		const r = buildReply(fixture('request.ics'), 'declined', ['otra@x.com', 'luz@x.com'], AHORA);
		const attendee = lineas(r ?? '').find((l) => l.startsWith('ATTENDEE')) ?? '';
		expect(attendee).toContain('luz@x.com');
		expect(attendee).toContain('PARTSTAT=DECLINED');
	});

	test('un asistente escrito con MAILTO: en mayúsculas también se encuentra', () => {
		const raw = fixture('request.ics').replace('mailto:luz@x.com', 'MAILTO:Luz@X.com');
		expect(buildReply(raw, 'accepted', ['luz@x.com'], AHORA)).not.toBeNull();
	});

	test('una dirección en blanco no matchea a nadie', () => {
		expect(buildReply(fixture('request.ics'), 'accepted', ['', '  '], AHORA)).toBeNull();
	});
});

describe('buildReply: el RECURRENCE-ID se echa si estaba', () => {
	test('aparece en la respuesta, con sus parámetros', () => {
		const r = buildReply(fixture('recurrence-id.ics'), 'accepted', ['juan@x.com'], AHORA) ?? '';
		expect(lineas(r)).toContain(
			'RECURRENCE-ID;TZID=America/Argentina/Buenos_Aires:20261222T150000'
		);
		expect(lineas(r)).toContain('SEQUENCE:1');
	});

	test('sin RECURRENCE-ID en la invitación, la respuesta no lo inventa', () => {
		const r = buildReply(fixture('request.ics'), 'accepted', ['juan@x.com'], AHORA) ?? '';
		expect(r).not.toContain('RECURRENCE-ID');
	});
});

describe('buildReply: cuando no hay respuesta válida devuelve null', () => {
	test.each([
		['reply.ics'],
		['cancel.ics'],
		['publish.ics'],
	])('el método de %s no es REQUEST', (nombre) => {
		expect(buildReply(fixture(nombre), 'accepted', ['juan@x.com'], AHORA)).toBeNull();
	});

	test('falta el ORGANIZER', () => {
		expect(buildReply(fixture('sin-organizer.ics'), 'accepted', ['juan@x.com'], AHORA)).toBeNull();
	});

	test('falta el UID', () => {
		expect(buildReply(fixture('sin-uid.ics'), 'accepted', ['juan@x.com'], AHORA)).toBeNull();
	});

	test('la persona no figura como asistente', () => {
		expect(buildReply(fixture('request.ics'), 'accepted', ['intruso@x.com'], AHORA)).toBeNull();
	});

	test('un asistente metido en un VALARM no cuenta', () => {
		expect(buildReply(fixture('con-valarm.ics'), 'accepted', ['alarma@x.com'], AHORA)).toBeNull();
	});

	test('texto que no es un calendario', () => {
		expect(buildReply(fixture('malformado.ics'), 'accepted', ['juan@x.com'], AHORA)).toBeNull();
	});
});

describe('buildReply: plegado a 75 octetos', () => {
	const uidLargo = `${'u'.repeat(120)}@ejemplo.com`;
	const raw = fixture('request.ics').replace('UID:evento-123@ejemplo.com', `UID:${uidLargo}`);
	const r = buildReply(raw, 'accepted', ['juan@x.com'], AHORA) ?? '';

	test('ninguna línea pasa de 75 octetos', () => {
		const enc = new TextEncoder();
		for (const l of r.split('\r\n')) {
			expect(enc.encode(l).length).toBeLessThanOrEqual(75);
		}
	});

	test('la línea larga sigue en otra que arranca con un espacio, y al juntarlas vuelve entera', () => {
		const ls = r.split('\r\n');
		const i = ls.findIndex((l) => l.startsWith('UID:'));
		expect(ls[i + 1].startsWith(' ')).toBe(true);
		expect(parseImip(r)?.event.uid).toBe(uidLargo);
	});

	test('con acentos no se corta un carácter por la mitad', () => {
		const raw2 = fixture('request.ics').replace(
			'Planificación\\, Q1\\; revisión',
			'Ñandú '.repeat(30).trim()
		);
		const r2 = buildReply(raw2, 'accepted', ['juan@x.com'], AHORA) ?? '';
		const enc = new TextEncoder();
		for (const l of r2.split('\r\n')) {
			expect(enc.encode(l).length).toBeLessThanOrEqual(75);
		}
		expect(r2).not.toContain('\uFFFD');
		expect(parseImip(r2)?.event.summary).toBe('Ñandú '.repeat(30).trim());
	});
});

describe('parámetros entre comillas con delimitadores adentro', () => {
	const raw = fixture('attendee-cn-comillas.ics');

	test('un CN con dos puntos no parte la dirección del asistente', () => {
		const juan = parseImip(raw)?.event.attendees[0];
		expect(juan?.email).toBe('juan@x.com');
		expect(juan?.name).toBe('Equipo: Juan');
	});

	test('un CN con punto y coma tampoco corta el parámetro ni la dirección', () => {
		const ab = parseImip(raw)?.event.attendees[1];
		expect(ab?.email).toBe('ab@x.com');
		expect(ab?.name).toBe('A; B');
	});

	test('buildReply encuentra a la persona aunque su CN lleve dos puntos', () => {
		const r = buildReply(raw, 'accepted', ['juan@x.com'], AHORA);
		expect(r).not.toBeNull();
		const att = lineas(r ?? '').find((l) => l.startsWith('ATTENDEE'));
		expect(att).toContain(':mailto:juan@x.com');
		expect(att).toContain('PARTSTAT=ACCEPTED');
		expect(att).toContain('CN="Equipo: Juan"');
	});

	test('buildReply también responde por quien tiene punto y coma en el CN', () => {
		const r = buildReply(raw, 'declined', ['ab@x.com'], AHORA);
		expect(r).not.toBeNull();
		expect(parseImip(r ?? '')?.event.attendees[0]?.email).toBe('ab@x.com');
	});
});

describe('un VEVENT suelto no es una invitación', () => {
	test('parseImip devuelve null si el VEVENT está fuera del VCALENDAR', () => {
		expect(parseImip(fixture('vevent-suelto.ics'))).toBeNull();
	});

	test('buildReply no fabrica una respuesta para un VEVENT suelto', () => {
		expect(buildReply(fixture('vevent-suelto.ics'), 'accepted', ['juan@x.com'], AHORA)).toBeNull();
	});

	test('un VEVENT dentro del VCALENDAR sigue funcionando', () => {
		expect(parseImip(fixture('request.ics'))?.event.uid).toBe('evento-123@ejemplo.com');
		expect(buildReply(fixture('request.ics'), 'accepted', ['juan@x.com'], AHORA)).not.toBeNull();
	});
});

describe('parseVevent mira un solo VCALENDAR bien cerrado', () => {
	const respuesta = (nombre: string) => buildReply(fixture(nombre), 'accepted', ['juan@x.com'], AHORA);

	test('el método de un calendario no se combina con el evento de otro', () => {
		expect(parseImip(fixture('dos-calendarios.ics'))).toBeNull();
		expect(respuesta('dos-calendarios.ics')).toBeNull();
	});

	test('un VEVENT sin su END:VEVENT y un END:VCALENDAR que no corresponde no es invitación', () => {
		expect(parseImip(fixture('cierre-invalido.ics'))).toBeNull();
		expect(respuesta('cierre-invalido.ics')).toBeNull();
	});

	test('un VCALENDAR sin cerrar no es invitación', () => {
		expect(parseImip(fixture('calendario-sin-cerrar.ics'))).toBeNull();
		expect(respuesta('calendario-sin-cerrar.ics')).toBeNull();
	});

	test('el METHOD después del VEVENT, en el mismo calendario, igual se lee', () => {
		expect(parseImip(fixture('method-despues.ics'))?.method).toBe('REQUEST');
		expect(parseImip(fixture('method-despues.ics'))?.event.uid).toBe('uno@ejemplo.com');
		expect(respuesta('method-despues.ics')).not.toBeNull();
	});

	test('un calendario normal sigue leyéndose', () => {
		expect(parseImip(fixture('request.ics'))?.method).toBe('REQUEST');
		expect(respuesta('request.ics')).not.toBeNull();
	});

	test('un segundo calendario después del primero se ignora y no pisa nada', () => {
		const msg = parseImip(fixture('segundo-calendario-de-basura.ics'));
		expect(msg?.method).toBe('REQUEST');
		expect(msg?.event.uid).toBe('uno@ejemplo.com');
		expect(msg?.event.cancelled).toBe(false);
		expect(respuesta('segundo-calendario-de-basura.ics')).not.toBeNull();
	});
});

describe('buildReply: la VTIMEZONE viaja en la respuesta (RFC 5546 §3.1.2)', () => {
	test('una zona propia del pedido se incluye antes del VEVENT', () => {
		const r = buildReply(fixture('con-vtimezone.ics'), 'accepted', ['juan@x.com'], AHORA) ?? '';
		const ls = lineas(r);
		const ini = ls.indexOf('BEGIN:VTIMEZONE');
		const fin = ls.indexOf('END:VTIMEZONE');
		expect(ini).toBeGreaterThan(-1);
		expect(fin).toBeGreaterThan(ini);
		expect(ls.indexOf('BEGIN:VEVENT')).toBeGreaterThan(fin);
		expect(ls).toContain('TZID:Custom/Zone');
		expect(ls).toContain('BEGIN:STANDARD');
		expect(ls).toContain('BEGIN:DAYLIGHT');
	});

	test('la zona referenciada sólo por el RECURRENCE-ID también se incluye', () => {
		const raw = fixture('con-vtimezone.ics').replace(/DTSTART;TZID=Custom\/Zone:\d+T\d+\r\n/, '');
		const r = buildReply(raw, 'accepted', ['juan@x.com'], AHORA) ?? '';
		expect(lineas(r)).toContain('TZID:Custom/Zone');
	});

	test('una zona IANA sin bloque VTIMEZONE en el pedido no agrega ninguna', () => {
		const r = buildReply(fixture('request.ics'), 'accepted', ['juan@x.com'], AHORA) ?? '';
		expect(r).not.toContain('VTIMEZONE');
		const conMadrid = fixture('request.ics').replace(/America\/Argentina\/Buenos_Aires/g, 'Europe/Madrid');
		const r2 = buildReply(conMadrid, 'accepted', ['juan@x.com'], AHORA) ?? '';
		expect(r2).toContain('DTSTART;TZID=Europe/Madrid');
		expect(r2).not.toContain('VTIMEZONE');
	});

	test('una zona referenciada pero no definida no rompe ni emite nada', () => {
		const raw = fixture('con-vtimezone.ics').replace(/Custom\/Zone/g, 'Otra/Zona').replace('TZID:Otra/Zona', 'TZID:Definida/Aparte');
		const r = buildReply(raw, 'accepted', ['juan@x.com'], AHORA);
		expect(r).not.toBeNull();
		expect(r).not.toContain('VTIMEZONE');
	});
});
