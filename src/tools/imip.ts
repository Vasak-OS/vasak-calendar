/**
 * iMIP (RFC 6047 / iTIP RFC 5546): leer una invitación que llegó por correo y
 * armar la respuesta, **sin nada de I/O**.
 *
 * ── Qué es y por qué va aparte ───────────────────────────────────────────────
 *
 * Entre servidores distintos, una invitación no viaja por CalDAV: llega como un
 * adjunto `text/calendar` con `METHOD:REQUEST` dentro de un correo, y la
 * respuesta sale como otro adjunto con `METHOD:REPLY` que el propio motor de
 * calendario del organizador procesa. El `vasak-accounts-sync` recibe el correo
 * y reconoce el adjunto; acá vive la lógica de calendario: desarmar el
 * `VCALENDAR`, sacar el `VEVENT` para mostrarlo como invitación accionable, y
 * generar el `REPLY` con el `PARTSTAT` que eligió la persona. Es texto a texto,
 * puro y probado con fixtures `.ics`, separado de quien lo recibe o lo manda.
 *
 * ── Honestidad y seguridad (decisión 2) ──────────────────────────────────────
 *
 * El `ORGANIZER` y los `ATTENDEE` son texto libre: una invitación que *dice*
 * venir de alguien no prueba nada. El modelo los entrega como datos sin
 * verificar —la ventana los muestra como «dice venir de», nunca como identidad
 * probada—, igual que `Person` en el detalle de un evento. Y una invitación la
 * manda cualquiera que sepa la dirección: por eso `parseImip` sólo **lee** y
 * `buildReply` sólo arma el texto; nada se acepta solo ni se dispara al abrir el
 * correo. Contestar es siempre una acción explícita de la persona.
 *
 * ── Robustez (nunca roto) ────────────────────────────────────────────────────
 *
 * Lo que no se entiende devuelve `null` en vez de romper: un cuerpo que no es un
 * `VCALENDAR` de agenda, sin `METHOD` o sin `VEVENT`, no se muestra como
 * invitación. Al generar el `REPLY`, si falta el organizador o la persona no
 * figura entre los asistentes, no hay respuesta válida que mandar: también
 * `null`, y la ventana muestra la acción como no disponible.
 */

import type { Partstat } from '@/tools/event-form';
import {
	formatIcalDate,
	type IcalProperty,
	parseLine,
	unescapeText,
	unfold,
} from '@/tools/ical-summary';

/** Los métodos de iTIP (RFC 5546). Sólo `REQUEST`/`CANCEL`/`REPLY` nos interesan hoy. */
export type ImipMethod =
	| 'PUBLISH'
	| 'REQUEST'
	| 'REPLY'
	| 'ADD'
	| 'CANCEL'
	| 'REFRESH'
	| 'COUNTER'
	| 'DECLINECOUNTER';

const IMIP_METHODS: readonly ImipMethod[] = [
	'PUBLISH',
	'REQUEST',
	'REPLY',
	'ADD',
	'CANCEL',
	'REFRESH',
	'COUNTER',
	'DECLINECOUNTER',
];

/**
 * Quien organiza o asiste, tal como viene en la invitación. **Texto sin
 * verificar**: refleja lo que dice el adjunto, no una identidad probada. Mismo
 * contrato que `Person` en el detalle de un evento.
 */
export interface ImipPerson {
	/** El `CN` del parámetro, sin comillas. Vacío si no venía. */
	name: string;
	/** La dirección de correo (la `CAL-ADDRESS` sin el esquema `mailto:`). */
	email: string;
	/** El `PARTSTAT` en minúscula (`accepted`, `declined`, `needs-action`, `tentative`), o vacío. */
	status: string;
	/** El `ROLE` (`REQ-PARTICIPANT`, `OPT-PARTICIPANT`, `CHAIR`, `NON-PARTICIPANT`), o vacío. */
	role: string;
	/** Si el organizador le pide respuesta (`RSVP=TRUE`). */
	rsvp: boolean;
}

/** El `VEVENT` de una invitación, con lo justo para mostrarlo y para contestarlo. */
export interface ImipEvent {
	/** El `UID`, que identifica el evento entre el organizador y la persona. */
	uid: string;
	/** El `SEQUENCE` (0 si no venía): sube cada vez que el organizador cambia el evento. */
	sequence: number;
	/** El `RECURRENCE-ID` en forma legible, o vacío: la invitación es a una sola repetición de una serie. */
	recurrenceId: string;
	/** El `SUMMARY` del evento, ya sin escapes. */
	summary: string;
	/** El `LOCATION`, ya sin escapes. */
	location: string;
	/** La `DESCRIPTION`, ya sin escapes. */
	description: string;
	/** El `DTSTART` en forma legible (`AAAA-MM-DD`, con hora y zona si tiene). */
	start: string;
	/** El `DTEND` en la misma forma, o vacío. */
	end: string;
	/** El organizador, o `null` si la invitación no lo trae. */
	organizer: ImipPerson | null;
	/** Los asistentes declarados. */
	attendees: ImipPerson[];
	/** Si la invitación cancela el evento (`METHOD:CANCEL` o `STATUS:CANCELLED`). */
	cancelled: boolean;
}

/** Una invitación leída de un adjunto `text/calendar`: su método y su evento. */
export interface ImipMessage {
	method: ImipMethod;
	event: ImipEvent;
}

/** Las propiedades del primer `VEVENT` y el `METHOD` del `VCALENDAR`. */
interface ParsedVevent {
	method: string;
	props: IcalProperty[];
}

/**
 * El estado al recorrer el **primer** `VCALENDAR`: si ya entramos a él y si lo
 * vimos cerrar, la pila de componentes abiertos **adentro** del calendario
 * (`inner`, sin contar al `VCALENDAR`), el `METHOD` de ese calendario, las
 * propiedades del primer `VEVENT` ya cerrado (`captured`) y las del que está
 * abierto (`current`), y si el anidamiento vino mal cerrado (`broken`).
 */
interface ScanState {
	inCalendar: boolean;
	calendarClosed: boolean;
	inner: string[];
	method: string;
	captured: IcalProperty[] | null;
	current: IcalProperty[] | null;
	broken: boolean;
}

/** El nombre del componente de una línea `BEGIN:`/`END:`, en mayúsculas. */
function componentOf(property: IcalProperty): string {
	return property.value.trim().toUpperCase();
}

/**
 * Abre un componente dentro del calendario; si es el primer `VEVENT` colgado
 * directamente del `VCALENDAR`, empieza a juntar sus propiedades.
 */
function openComponent(state: ScanState, component: string): void {
	if (state.inner.length === 0 && component === 'VEVENT' && state.captured === null) {
		state.current = [];
	}
	state.inner.push(component);
}

/**
 * Cierra un componente dentro del calendario. Devuelve `true` cuando hay que
 * frenar el recorrido: al cerrar el `VCALENDAR` (listo), o ante un cierre que no
 * corresponde al componente abierto (`broken`, anidamiento inválido). Al cerrar
 * bien el primer `VEVENT`, fija lo que juntó.
 */
function closeComponent(state: ScanState, component: string): boolean {
	if (component === 'VCALENDAR' && state.inner.length === 0) {
		state.calendarClosed = true;
		return true;
	}
	if (state.inner.pop() !== component) {
		state.broken = true;
		return true;
	}
	if (component === 'VEVENT' && state.current !== null) {
		if (state.captured === null) {
			state.captured = state.current;
		}
		state.current = null;
	}
	return false;
}

/**
 * Una propiedad que no es `BEGIN`/`END`: el `METHOD` cuenta sólo al nivel del
 * calendario (venga antes o después del evento), y lo demás sólo si estamos
 * directamente dentro del primer `VEVENT` (un `VALARM` anidado no entra).
 */
function collectProperty(state: ScanState, property: IcalProperty): void {
	if (state.inner.length === 0 && property.name === 'METHOD' && !state.method) {
		state.method = property.value.trim().toUpperCase();
	} else if (state.inner.length === 1 && state.inner[0] === 'VEVENT' && state.current !== null) {
		state.current.push(property);
	}
}

/**
 * Saca el `METHOD` y las propiedades del **primer** `VEVENT` del **primer**
 * `VCALENDAR` bien cerrado.
 *
 * Se mira un solo calendario a propósito: así el `METHOD` y el evento salen
 * siempre del mismo, y un `VEVENT` suelto —fuera de cualquier calendario, en un
 * segundo calendario, o tras uno ya cerrado— no es una invitación. Un cierre que
 * no corresponde (anidamiento inválido) o un calendario sin cerrar tampoco
 * cuentan: ante un cuerpo torcido se muestra nada, no algo inventado (decisión
 * 2). Un `VALARM` anidado o un segundo `VEVENT` del mismo calendario no aportan
 * propiedades. Devuelve `null` si no hay un `VEVENT` que leer.
 */
function parseVevent(raw: string): ParsedVevent | null {
	const state: ScanState = {
		inCalendar: false,
		calendarClosed: false,
		inner: [],
		method: '',
		captured: null,
		current: null,
		broken: false,
	};
	for (const line of unfold(raw)) {
		const property = parseLine(line);
		if (!property) {
			continue;
		}
		if (!state.inCalendar) {
			state.inCalendar = property.name === 'BEGIN' && componentOf(property) === 'VCALENDAR';
		} else if (property.name === 'BEGIN') {
			openComponent(state, componentOf(property));
		} else if (property.name === 'END') {
			if (closeComponent(state, componentOf(property))) {
				break;
			}
		} else {
			collectProperty(state, property);
		}
	}
	if (state.broken || !state.calendarClosed || state.captured === null) {
		return null;
	}
	return { method: state.method, props: state.captured };
}

/** La primera propiedad con ese nombre, o `undefined`. */
function first(props: IcalProperty[], name: string): IcalProperty | undefined {
	return props.find((property) => property.name === name);
}

/**
 * El valor de un parámetro (`CN`, `PARTSTAT`, `ROLE`, `RSVP`), sin las comillas
 * que iCalendar pone cuando el valor trae comas o dos puntos. Vacío si no está.
 */
function paramOf(params: string[], key: string): string {
	const upper = key.toUpperCase();
	for (const param of params) {
		const eq = param.indexOf('=');
		if (eq < 0) {
			continue;
		}
		if (param.slice(0, eq).toUpperCase() === upper) {
			const value = param.slice(eq + 1);
			if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
				return value.slice(1, -1);
			}
			return value;
		}
	}
	return '';
}

/**
 * La dirección de una `CAL-ADDRESS`: el valor sin el esquema `mailto:` (sin
 * mirar mayúsculas) y recortado. Lo que no es un `mailto:` vuelve tal cual.
 */
function calAddress(value: string): string {
	const trimmed = value.trim();
	const match = /^mailto:(.*)$/i.exec(trimmed);
	return (match ? match[1] : trimmed).trim();
}

/** Arma una `ImipPerson` de una propiedad `ORGANIZER` o `ATTENDEE`. */
function personOf(property: IcalProperty): ImipPerson {
	return {
		name: paramOf(property.params, 'CN'),
		email: calAddress(property.value),
		status: paramOf(property.params, 'PARTSTAT').toLowerCase(),
		role: paramOf(property.params, 'ROLE').toUpperCase(),
		rsvp: paramOf(property.params, 'RSVP').toUpperCase() === 'TRUE',
	};
}

/**
 * Lee un adjunto `text/calendar` como invitación. Devuelve `null` si no es un
 * mensaje de agendamiento que entendamos: sin un `METHOD` conocido o sin un
 * `VEVENT`, no se muestra como invitación (nunca roto).
 */
export function parseImip(raw: string): ImipMessage | null {
	const parsed = parseVevent(raw);
	if (!parsed) {
		return null;
	}
	if (!(IMIP_METHODS as readonly string[]).includes(parsed.method)) {
		return null;
	}
	const method = parsed.method as ImipMethod;
	const props = parsed.props;
	const organizerProp = first(props, 'ORGANIZER');
	const statusProp = first(props, 'STATUS');
	const startProp = first(props, 'DTSTART');
	const endProp = first(props, 'DTEND');
	const recurrenceProp = first(props, 'RECURRENCE-ID');
	const sequence = Number.parseInt(first(props, 'SEQUENCE')?.value ?? '', 10);
	const event: ImipEvent = {
		uid: first(props, 'UID')?.value.trim() ?? '',
		sequence: Number.isInteger(sequence) && sequence >= 0 ? sequence : 0,
		recurrenceId: recurrenceProp ? formatIcalDate(recurrenceProp.value, recurrenceProp.params) : '',
		summary: unescapeText(first(props, 'SUMMARY')?.value ?? ''),
		location: unescapeText(first(props, 'LOCATION')?.value ?? ''),
		description: unescapeText(first(props, 'DESCRIPTION')?.value ?? ''),
		start: startProp ? formatIcalDate(startProp.value, startProp.params) : '',
		end: endProp ? formatIcalDate(endProp.value, endProp.params) : '',
		organizer: organizerProp ? personOf(organizerProp) : null,
		attendees: props.filter((p) => p.name === 'ATTENDEE').map(personOf),
		cancelled:
			method === 'CANCEL' || (statusProp?.value.trim().toUpperCase() ?? '') === 'CANCELLED',
	};
	return { method, event };
}

/** El `PARTSTAT` de iCalendar para cada respuesta que ofrece la ventana. */
const PARTSTAT_OF: Record<Partstat, string> = {
	accepted: 'ACCEPTED',
	declined: 'DECLINED',
	tentative: 'TENTATIVE',
};

/** Identifica al programa en el `PRODID` del `REPLY` que generamos. */
const PRODID = '-//Vasak-OS//vasak-calendar//ES';

/**
 * Arma el `METHOD:REPLY` que contesta una invitación recibida.
 *
 * Toma el **mismo crudo** que `parseImip` muestra: así la respuesta echa de
 * vuelta el `UID`, el `SEQUENCE`, el `RECURRENCE-ID` y el `ORGANIZER` tal como
 * llegaron —que es lo que el motor del organizador usa para casar la respuesta
 * con la invitación—, sin depender de cómo se mostró. El `ATTENDEE` que se
 * escribe es **sólo** el de la persona, con su `PARTSTAT` fijado (RFC 5546: un
 * `REPLY` lleva únicamente a quien responde).
 *
 * `me` son las direcciones propias de la cuenta (para encontrarse entre los
 * asistentes); `now` es el instante del `DTSTAMP`. Devuelve `null` cuando no hay
 * respuesta válida que mandar: el método no es `REQUEST`, falta el `ORGANIZER`,
 * falta el `UID`, o la persona no figura como asistente.
 */
export function buildReply(
	raw: string,
	partstat: Partstat,
	me: string[],
	now: Date
): string | null {
	const parsed = parseVevent(raw);
	if (parsed?.method !== 'REQUEST') {
		return null;
	}
	const props = parsed.props;
	const organizer = first(props, 'ORGANIZER');
	const uid = first(props, 'UID');
	if (!organizer || !uid?.value.trim()) {
		return null;
	}
	const mine = new Set(me.map((address) => address.trim().toLowerCase()).filter(Boolean));
	const attendee = props.find(
		(p) => p.name === 'ATTENDEE' && mine.has(calAddress(p.value).toLowerCase())
	);
	if (!attendee) {
		return null;
	}

	const recurrence = first(props, 'RECURRENCE-ID');
	const summary = first(props, 'SUMMARY');
	const start = first(props, 'DTSTART');

	const vevent: string[] = [renderProp('UID', [], uid.value)];
	if (recurrence) {
		vevent.push(renderProp('RECURRENCE-ID', recurrence.params, recurrence.value));
	}
	vevent.push(
		renderProp('ORGANIZER', organizer.params, organizer.value),
		renderProp('ATTENDEE', replyAttendeeParams(attendee.params, partstat), attendee.value)
	);
	if (summary) {
		vevent.push(renderProp('SUMMARY', summary.params, summary.value));
	}
	if (start) {
		vevent.push(renderProp('DTSTART', start.params, start.value));
	}
	vevent.push(
		renderProp('SEQUENCE', [], String(sequenceOf(props))),
		renderProp('DTSTAMP', [], stampUtc(now)),
		'REQUEST-STATUS:2.0;Success'
	);

	const lines: string[] = [
		'BEGIN:VCALENDAR',
		`PRODID:${PRODID}`,
		'VERSION:2.0',
		'METHOD:REPLY',
		...referencedTimezones(raw, [recurrence, start]),
		'BEGIN:VEVENT',
		...vevent,
		'END:VEVENT',
		'END:VCALENDAR',
	];

	return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

/**
 * Las definiciones `VTIMEZONE` del pedido que hacen falta para entender las
 * fechas que el `REPLY` echa de vuelta. Sin la `VTIMEZONE` que su `TZID` nombra,
 * el motor del organizador no puede resolver la hora de la repetición (RFC 5546
 * §3.1.2). Devuelve sus líneas crudas, listas para re-plegar, o nada si las
 * fechas no nombran ninguna zona o el pedido no traía esa definición.
 */
function referencedTimezones(raw: string, properties: (IcalProperty | undefined)[]): string[] {
	const needed = new Set<string>();
	for (const property of properties) {
		const tzid = property ? paramOf(property.params, 'TZID') : '';
		if (tzid) {
			needed.add(tzid);
		}
	}
	if (needed.size === 0) {
		return [];
	}
	const zones = collectVtimezones(raw);
	const lines: string[] = [];
	for (const tzid of needed) {
		const block = zones.get(tzid);
		if (block) {
			lines.push(...block);
		}
	}
	return lines;
}

/** Lo que se va juntando de un bloque `VTIMEZONE`: sus líneas, su anidamiento y su `TZID`. */
interface ZoneScan {
	block: string[] | null;
	depth: number;
	tzid: string;
}

/**
 * Suma una línea al barrido de zonas: abre un bloque al ver `BEGIN:VTIMEZONE`, le
 * agrega cada línea hasta su `END` (siguiendo los `STANDARD`/`DAYLIGHT` anidados)
 * y, al cerrarlo, lo guarda bajo su `TZID`.
 */
function absorbZoneLine(
	scan: ZoneScan,
	line: string,
	property: IcalProperty | null,
	zones: Map<string, string[]>
): void {
	const name = property?.name;
	if (scan.block === null) {
		if (name === 'BEGIN' && property?.value.trim().toUpperCase() === 'VTIMEZONE') {
			scan.block = [line];
			scan.depth = 1;
			scan.tzid = '';
		}
		return;
	}
	scan.block.push(line);
	if (name === 'BEGIN') {
		scan.depth += 1;
	} else if (name === 'TZID' && scan.depth === 1 && !scan.tzid) {
		scan.tzid = property?.value.trim() ?? '';
	} else if (name === 'END') {
		scan.depth -= 1;
		if (scan.depth === 0) {
			if (scan.tzid) {
				zones.set(scan.tzid, scan.block);
			}
			scan.block = null;
		}
	}
}

/**
 * Los bloques `VTIMEZONE` del `VCALENDAR`, por su `TZID`, como líneas ya
 * desplegadas (listas para re-plegar). Se guarda el bloque entero —con sus
 * `STANDARD`/`DAYLIGHT` anidados— para re-emitirlo tal cual.
 */
function collectVtimezones(raw: string): Map<string, string[]> {
	const zones = new Map<string, string[]>();
	const scan: ZoneScan = { block: null, depth: 0, tzid: '' };
	for (const line of unfold(raw)) {
		absorbZoneLine(scan, line, parseLine(line), zones);
	}
	return zones;
}

/** El `SEQUENCE` del evento como entero no negativo (0 si no venía o es raro). */
function sequenceOf(props: IcalProperty[]): number {
	const value = Number.parseInt(first(props, 'SEQUENCE')?.value ?? '', 10);
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Los parámetros del `ATTENDEE` de la respuesta: los del original **sin** su
 * `PARTSTAT` ni su `RSVP` viejos, más el `PARTSTAT` nuevo. Se conserva el resto
 * (`CN`, `ROLE`) para que el organizador reconozca a la persona.
 */
function replyAttendeeParams(params: string[], partstat: Partstat): string[] {
	const kept = params.filter((param) => {
		const name = param.slice(0, Math.max(0, param.indexOf('='))).toUpperCase();
		return name !== 'PARTSTAT' && name !== 'RSVP';
	});
	kept.push(`PARTSTAT=${PARTSTAT_OF[partstat]}`);
	return kept;
}

/** Arma una línea `NOMBRE;PARAM:valor`, con los parámetros tal como vinieron. */
function renderProp(name: string, params: string[], value: string): string {
	const head = params.length > 0 ? `${name};${params.join(';')}` : name;
	return `${head}:${value}`;
}

/** Dos dígitos, con el cero adelante. */
function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

/** Un instante como `DTSTAMP` en UTC: `AAAAMMDDTHHMMSSZ`. */
function stampUtc(date: Date): string {
	return (
		`${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
		`T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
	);
}

/**
 * Pliega una línea a 75 octetos, como pide iCalendar: lo que pasa sigue en la
 * línea de abajo con un espacio adelante (que cuenta para el límite). Se mide en
 * bytes UTF-8 y se corta en el borde de un carácter, nunca en medio de uno.
 */
function foldLine(line: string): string {
	const encoder = new TextEncoder();
	const pieces: string[] = [];
	let current = '';
	let bytes = 0;
	for (const char of line) {
		const size = encoder.encode(char).length;
		const limit = pieces.length === 0 ? 75 : 74;
		if (bytes + size > limit) {
			pieces.push(current);
			current = '';
			bytes = 0;
		}
		current += char;
		bytes += size;
	}
	pieces.push(current);
	return pieces.map((piece, index) => (index === 0 ? piece : ` ${piece}`)).join('\r\n');
}
