/**
 * La lógica del formulario de un evento, sin nada de Vue: partir los
 * identificadores globales, validar lo que eligió la persona y armar el parche
 * JSON que entiende `PutEvent` del almacén (ver `store.rs`).
 *
 * Va aparte del componente porque es lo que decide qué se sube al servidor —y
 * una fecha mal armada o un rango dado vuelta no se ven hasta que el evento cae
 * de lugar—, así que se prueba sin montar nada.
 */

import {
	type IcalDate,
	icalDateTimeAmbiguous,
	icalDateTimeToInstant,
	pickerToIcalWithOrigin,
} from '@/tools/ical-date';

/** Lo que el formulario junta de la persona. */
export interface EventFormState {
	/** El título (`SUMMARY`). */
	summary: string;
	/** El calendario elegido, con su id global `cuenta/calendario`. */
	calendar: string;
	allDay: boolean;
	/** El valor del campo de comienzo: `AAAA-MM-DD` o `AAAA-MM-DDTHH:MM`. */
	start: string;
	/** El valor del campo de fin, en el mismo formato que `start`. */
	end: string;
	/**
	 * El instante (ISO) del que se cargó el comienzo —del `.ics` importado o del
	 * evento que se edita—, o `null` al crear en blanco. Sirve para no perder la
	 * ocurrencia en la hora que se repite al terminar el horario de verano: ahí el
	 * reloj de pared no anota cuál de las dos es, pero el instante sí (ver
	 * `pickerToIcalWithOrigin`). Un campo que la persona reescribe deja de calzar
	 * con su origen y vuelve al reloj de pared.
	 */
	startInstant?: string | null;
	/** El instante (ISO) del que se cargó el fin, como `startInstant`. */
	endInstant?: string | null;
	location: string;
	description: string;
	/** Las categorías, separadas por coma tal como las escribe la persona. */
	categories: string;
}

/**
 * Las categorías del campo de texto como lista: se parten por coma, se recorta
 * cada una y se descartan las vacías. «Trabajo, , Casa» → `["Trabajo", "Casa"]`.
 */
export function parseCategories(text: string): string[] {
	return text
		.split(',')
		.map((name) => name.trim())
		.filter(Boolean);
}

/** Un id global partido en la cuenta y el número local del objeto. */
export interface GlobalParts {
	accountId: string;
	/** El número local, que es lo que piden `PutEvent`/`DeleteEvent`. */
	localId: string;
}

/**
 * Parte un id global `cuenta/número` en sus dos partes, por la **primera**
 * barra: la cuenta nunca tiene una, y el número es un entero. Devuelve `null` si
 * no tiene la forma esperada —falta una parte—, que la ventana trata como un
 * objeto que no se puede escribir.
 */
export function splitGlobalId(global: string): GlobalParts | null {
	const cut = global.indexOf('/');
	if (cut <= 0 || cut === global.length - 1) {
		return null;
	}
	return { accountId: global.slice(0, cut), localId: global.slice(cut + 1) };
}

export type Partstat = 'accepted' | 'declined' | 'tentative';

/**
 * Parche conservador para contestar una invitación: sólo `{ id, partstat }`, que
 * el sync traduce a fijar mi PARTSTAT. `null` si el evento no tiene id local válido.
 */
export function buildRsvp(
	event: { uid: string; calendar: string },
	partstat: Partstat
): { accountId: string; calendarId: string; patch: { id: number; partstat: Partstat } } | null {
	const calendar = splitGlobalId(event.calendar);
	const id = Number(splitGlobalId(event.uid)?.localId);
	if (!calendar || !Number.isInteger(id) || id <= 0) {
		return null;
	}
	return { accountId: calendar.accountId, calendarId: calendar.localId, patch: { id, partstat } };
}

/**
 * Parche conservador para marcar —o desmarcar— hecho un bloque de objetivo
 * (`vasak-calendar#10`, Fase 3): sólo `{ id, x_props: { 'X-VASAK-GOAL-DONE': … } }`,
 * que el sync escribe en el bloque sin tocar su `X-VASAK-GOAL`. Desmarcar escribe
 * `'false'` (no se borra la línea). `null` si el evento no tiene id local válido.
 */
export function buildGoalDone(
	event: { uid: string; calendar: string },
	done: boolean
): {
	accountId: string;
	calendarId: string;
	patch: { id: number; x_props: Record<string, string> };
} | null {
	const calendar = splitGlobalId(event.calendar);
	const id = Number(splitGlobalId(event.uid)?.localId);
	if (!calendar || !Number.isInteger(id) || id <= 0) {
		return null;
	}
	return {
		accountId: calendar.accountId,
		calendarId: calendar.localId,
		patch: { id, x_props: { 'X-VASAK-GOAL-DONE': done ? 'true' : 'false' } },
	};
}

/** El parche armado y a dónde mandarlo, o la clave del aviso de lo que falta. */
export type BuildResult =
	| {
			ok: true;
			accountId: string;
			/** El número local del calendario, para `PutEvent`. */
			calendarId: string;
			/** El objeto JSON que se serializa como `payload`. */
			patch: Record<string, unknown>;
	  }
	| { ok: false; error: string };

/**
 * Arma el parche de los campos del formulario —título, fechas y, sólo si se
 * escribieron, ubicación y descripción— o dice qué falta con una clave de i18n.
 *
 * Es la parte común de crear y editar. La ubicación y la descripción en blanco
 * **no se mandan** (ausentes): al crear, para no dejar campos vacíos explícitos;
 * al editar, porque la ocurrencia no las trae y la escritura es conservadora
 * (ausente no toca, ver `store::put_event`), así que un campo que la vista no
 * cargó no se pisa. Las fechas pasan por `pickerToIcalWithOrigin`, que elige
 * `DATE` o `DATE-TIME` según todo-el-día y, en la hora ambigua de la vuelta del
 * horario de verano, emite el instante exacto en UTC para no perder la ocurrencia.
 */
function buildPatch(
	state: EventFormState,
	zone: string
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
	const summary = state.summary.trim();
	if (!summary) {
		return { ok: false, error: 'editor.faltaTitulo' };
	}
	const start = pickerToIcalWithOrigin(state.start, zone, state.allDay, state.startInstant ?? null);
	const end = pickerToIcalWithOrigin(state.end, zone, state.allDay, state.endInstant ?? null);
	if (!start || !end) {
		return { ok: false, error: 'editor.fechaInvalida' };
	}
	if (mixedAmbiguousFrame(start, end, zone, state.allDay)) {
		return { ok: false, error: 'editor.rangoInvalido' };
	}
	if (!startsBeforeEnd(start, end)) {
		return { ok: false, error: 'editor.rangoInvalido' };
	}

	const patch: Record<string, unknown> = { summary, start, end };
	const location = state.location.trim();
	if (location) {
		patch.location = location;
	}
	const description = state.description.trim();
	if (description) {
		patch.description = description;
	}
	// Las categorías viajan con la ocurrencia (a diferencia de ubicación y
	// descripción), así que el formulario las carga y las manda siempre: una lista
	// vacía las saca al editar, y al crear no deja ninguna línea (es un no-op).
	patch.categories = parseCategories(state.categories);
	return { ok: true, patch };
}

/**
 * Arma lo necesario para crear un evento a partir del formulario, o dice qué
 * falta con una clave de i18n. El parche de **crear** no lleva `id`: el
 * sincronizador genera el `UID`.
 */
export function buildCreate(state: EventFormState, zone: string): BuildResult {
	const parts = splitGlobalId(state.calendar);
	if (!parts) {
		return { ok: false, error: 'editor.faltaCalendario' };
	}
	const built = buildPatch(state, zone);
	if (!built.ok) {
		return built;
	}
	return { ok: true, accountId: parts.accountId, calendarId: parts.localId, patch: built.patch };
}

/**
 * Arma lo necesario para **editar** un evento, o dice qué falta con una clave de
 * i18n.
 *
 * A diferencia de crear, el parche lleva el `id` **local** del evento —el número
 * de `eventUid`, partido de su id global `cuenta/número`—, que es lo que pide
 * `PutEvent` para saber a cuál editar. La cuenta y el calendario salen de
 * `calendar` (el id global del calendario del evento), no del desplegable: al
 * editar no se puede mover de calendario. Si el id del evento o el del
 * calendario no tienen la forma `cuenta/número`, el evento no se puede escribir.
 */
export function buildEdit(state: EventFormState, zone: string, eventUid: string): BuildResult {
	const calendarParts = splitGlobalId(state.calendar);
	if (!calendarParts) {
		return { ok: false, error: 'editor.faltaCalendario' };
	}
	const eventParts = splitGlobalId(eventUid);
	if (!eventParts) {
		return { ok: false, error: 'editor.noSePuede' };
	}
	const id = Number(eventParts.localId);
	if (!Number.isInteger(id) || id <= 0) {
		return { ok: false, error: 'editor.noSePuede' };
	}
	const built = buildPatch(state, zone);
	if (!built.ok) {
		return built;
	}
	return {
		ok: true,
		accountId: calendarParts.accountId,
		calendarId: calendarParts.localId,
		patch: { id, ...built.patch },
	};
}

/**
 * Si los dos extremos de un rango con hora van en **marcos distintos** cuando la
 * hora es ambigua: uno fijado a su instante exacto en UTC (su ocurrencia
 * conservada, un valor terminado en `Z`, ver `pickerToIcalWithOrigin`) y el otro
 * como reloj de pared ambiguo —el que la persona reescribió— que el almacén
 * resuelve por la primera ocurrencia (RFC 5545).
 *
 * Ese par es peligroso aunque los dos extremos no caigan en el mismo minuto: el
 * instante fijado puede ser la segunda ocurrencia y el reloj suelto resolverse a la
 * primera, del otro lado, y el almacén guardaría el rango dado vuelta —un fin antes
 * del comienzo— mientras el formulario lo vio en orden (p. ej. en Madrid, un
 * comienzo conservado en la segunda `02:30` y un fin reescrito a `02:45`). No se
 * adivina cuál ocurrencia quiso: se rechaza, como todo rango de la hora repetida
 * que no se puede guardar sin suponer. En UTC nada es ambiguo y todo el día no
 * lleva hora, así que no aplica.
 */
function mixedAmbiguousFrame(
	start: IcalDate,
	end: IcalDate,
	zone: string,
	allDay: boolean
): boolean {
	if (allDay || zone === 'UTC') {
		return false;
	}
	const startPinned = start.value.endsWith('Z');
	const endPinned = end.value.endsWith('Z');
	const startLoose = !startPinned && icalDateTimeAmbiguous(start);
	const endLoose = !endPinned && icalDateTimeAmbiguous(end);
	return (startPinned && endLoose) || (endPinned && startLoose);
}

/**
 * Si el comienzo es anterior al fin.
 *
 * **Todo el día** (`DATE`): sin hora ni zona, basta ordenar las cadenas
 * (`AAAAMMDD`). El fin puede ser igual al comienzo —un solo día—, que el almacén
 * cierra en el día siguiente.
 *
 * **Con hora** (`DATE-TIME`): se comparan los **instantes** que de verdad se
 * guardan (ver `icalDateTimeToInstant`), no las cadenas del reloj de pared, salvo
 * un caso: la hora que se repite al terminar el horario de verano. Ahí dos relojes
 * de pared distintos del mismo minuto son ambiguos —el formato no anota cuál de
 * las dos ocurrencias es—, así que un evento de `01:30` a `01:30:30` que cruza esa
 * vuelta parece de media hora pero el almacén lo guardaría colapsado en el mismo
 * minuto, y comparar cadenas lo dejaba pasar. Cuando los dos extremos caen en el
 * mismo minuto y ese minuto es ambiguo, se rechaza en vez de guardarse corto en
 * silencio. Un mismo minuto **no** ambiguo sí compara sus segundos (un evento
 * sub-minuto importado, que el almacén conserva). El par mezclado —un extremo
 * fijado a su instante exacto y el otro un reloj de pared ambiguo— lo ataja antes
 * `mixedAmbiguousFrame`, así que acá no hace falta mirar el fin. Si algún extremo no resuelve a
 * instante —no debería, ya pasó por `pickerToIcal`—, se cae a la comparación de
 * cadenas para no bloquear por un valor inesperado.
 */
function startsBeforeEnd(start: IcalDate, end: IcalDate): boolean {
	if (start.params.includes('VALUE=DATE')) {
		return start.value <= end.value;
	}
	const startAt = icalDateTimeToInstant(start);
	const endAt = icalDateTimeToInstant(end);
	if (!startAt || !endAt) {
		return start.value < end.value;
	}
	const mismoMinuto =
		Math.floor(startAt.getTime() / 60_000) === Math.floor(endAt.getTime() / 60_000);
	if (mismoMinuto && icalDateTimeAmbiguous(start)) {
		return false;
	}
	return startAt.getTime() < endAt.getTime();
}
