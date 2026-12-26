/**
 * Pasar lo que elige el formulario de un evento a una fecha de iCalendar, y al
 * revés.
 *
 * ── Por qué va aparte y con pruebas ──────────────────────────────────────────
 *
 * Es el borde donde una fecha deja de ser «lo que marcó la persona» y pasa a ser
 * lo que se sube al servidor con su credencial. Equivocarse acá no rompe nada a
 * la vista —el evento se guarda, aparece en la cuadrícula— pero cae un día o una
 * hora de lugar, o peor: una fecha de todo-el-día que sale con hora termina a las
 * nueve de la noche del día anterior en Buenos Aires, que es el mismo error que
 * `mes.ts` existe para no cometer, ahora del lado de la escritura.
 *
 * ── Las dos formas de una fecha de iCalendar ─────────────────────────────────
 *
 *  - **Con hora** (`DATE-TIME`): `AAAAMMDDTHHMMSS` con `TZID=<zona>`, o
 *    `AAAAMMDDTHHMMSSZ` sin parámetro cuando la zona es UTC. El valor es el
 *    **reloj de pared** en esa zona: no se convierte a ningún instante acá —el
 *    servidor resuelve la zona con el mismo lector que la lectura—, así que lo
 *    que la persona escribió es lo que se escribe, con su zona pegada.
 *  - **Todo el día** (`DATE`): `AAAAMMDD` con `VALUE=DATE` y **sin** zona. Un
 *    día entero no tiene hora ni huso: ponérselos lo correría al mirarlo desde
 *    otra zona.
 *
 * El parche que se arma con esto es `{ value, params }`, tal como lo espera
 * `PutEvent` del almacén (ver `store.rs`).
 */

import { type Civil, civilDe, desplazamientoDe, instanteDe } from '@/tools/zona';

/** Una fecha lista para el parche de `PutEvent`: el valor y sus parámetros. */
export interface IcalDate {
	value: string;
	params: string[];
}

/** Dos dígitos, con el cero adelante. */
function pad2(n: number): string {
	return String(n).padStart(2, '0');
}

/** Cuatro dígitos de año, con ceros adelante. */
function pad4(n: number): string {
	return String(n).padStart(4, '0');
}

/**
 * La fecha de todo-el-día de un `<input type="date">` (`AAAA-MM-DD`) como
 * `DATE` de iCalendar.
 *
 * Sin zona ni hora a propósito: un día entero es el mismo día en cualquier huso,
 * y pegarle una zona lo correría. Un valor que no tiene la forma de una fecha
 * —vacío, a medio escribir— devuelve `null`: no se inventa una fecha, se rechaza
 * y la ventana no deja guardar.
 */
export function allDayToIcal(day: string): IcalDate | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!match) {
		return null;
	}
	return {
		value: `${match[1]}${match[2]}${match[3]}`,
		params: ['VALUE=DATE'],
	};
}

/**
 * La fecha-hora de un `<input type="datetime-local">` (`AAAA-MM-DDTHH:MM`),
 * interpretada como el reloj de pared de `zone`, como `DATE-TIME` de iCalendar.
 *
 * Los segundos van en cero: el campo no los pide. Con la zona en UTC se escribe
 * la marca `Z` y ningún parámetro, que es la forma canónica; con cualquier otra,
 * el valor crudo y el `TZID`. No se convierte a ningún instante: el valor es la
 * hora que la persona ve, y la zona viaja con él.
 *
 * Un valor que no tiene la forma esperada devuelve `null`.
 */
export function dateTimeToIcal(wall: string, zone: string): IcalDate | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(wall);
	if (!match) {
		return null;
	}
	const [, y, mo, d, h, mi, s] = match;
	const stamp = `${y}${mo}${d}T${h}${mi}${s ?? '00'}`;
	if (zone === 'UTC') {
		return { value: `${stamp}Z`, params: [] };
	}
	return { value: stamp, params: [`TZID=${zone}`] };
}

/**
 * Arma la fecha del parche a partir de lo que tiene el formulario: el valor del
 * campo y si es de todo el día.
 *
 * Es el único punto por el que pasa el formulario: así no decide en dos lados si
 * mandar `DATE` o `DATE-TIME`.
 */
export function pickerToIcal(value: string, zone: string, allDay: boolean): IcalDate | null {
	return allDay ? allDayToIcal(value) : dateTimeToIcal(value, zone);
}

/**
 * El instante exacto como `DATE-TIME` de iCalendar en UTC (`AAAAMMDDTHHMMSSZ`).
 *
 * A diferencia de `dateTimeToIcal`, que escribe el reloj de pared con su `TZID`,
 * esto fija el instante sin ambigüedad. Se usa para la hora que se repite al
 * terminar el horario de verano, donde el reloj de pared no alcanza para decir
 * cuál de las dos ocurrencias es (ver `pickerToIcalWithOrigin`). `null` si el
 * instante no es una fecha válida.
 */
export function instantToIcalUtc(iso: string): IcalDate | null {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) {
		return null;
	}
	const stamp =
		`${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
		`T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
	return { value: `${stamp}Z`, params: [] };
}

/**
 * Como `pickerToIcal`, pero conserva la **ocurrencia** cuando la hora es ambigua.
 *
 * Un `<input type="datetime-local">` lleva el reloj de pared, y en la hora que se
 * repite al terminar el horario de verano ese reloj ocurre dos veces: el campo no
 * anota cuál. Si el formulario arrancó de un instante (`origin`: el que trae el
 * `.ics` importado o el evento que se edita) y la persona **no** cambió el campo
 * —el valor sigue siendo el que ese instante dibuja—, se emite el instante exacto
 * en UTC (`Z`) en vez del reloj con `TZID`, que el almacén resolvería por la
 * primera ocurrencia y colapsaría la duración de un evento que cruza la vuelta.
 *
 * Sólo entra en juego con la hora ambigua y con un origen que todavía calza: en
 * cualquier otro caso —todo el día, sin origen, hora no ambigua, o un campo que la
 * persona reescribió— devuelve exactamente lo mismo que `pickerToIcal`, así que el
 * camino de siempre no cambia.
 */
export function pickerToIcalWithOrigin(
	value: string,
	zone: string,
	allDay: boolean,
	origin: string | null
): IcalDate | null {
	const ical = pickerToIcal(value, zone, allDay);
	if (!ical || allDay || !origin || !icalDateTimeAmbiguous(ical)) {
		return ical;
	}
	// La persona reescribió el campo: el reloj ya no es el que dibuja el origen, así
	// que el origen dejó de valer y se cae al reloj de pared.
	if (isoToDateTimePicker(origin, zone) !== value) {
		return ical;
	}
	return instantToIcalUtc(origin) ?? ical;
}

/**
 * El valor con el que abrir un `<input type="date">` a partir de un instante,
 * leído en la zona de la agenda: `AAAA-MM-DD`.
 *
 * Para todo-el-día se lee en UTC, no en la zona: el almacén guarda un día
 * completo como la medianoche UTC de ese día, y leerlo en otra zona lo correría
 * —en Buenos Aires esa medianoche es el día anterior—, igual que en `mes.ts`.
 */
export function isoToDatePicker(iso: string, allDay: boolean, zone: string): string {
	const civil = civilDe(new Date(iso), allDay ? 'UTC' : zone);
	return civilToDate(civil);
}

/**
 * El valor con el que abrir un `<input type="datetime-local">` a partir de un
 * instante, leído como el reloj de pared de la zona de la agenda:
 * `AAAA-MM-DDTHH:MM`, o `AAAA-MM-DDTHH:MM:SS` cuando el instante no cae en un
 * minuto redondo.
 *
 * ── Los segundos no se tiran ─────────────────────────────────────────────────
 *
 * `Civil` sólo llega al minuto —lo comparte toda la cuadrícula y ahí el segundo
 * no hace falta—, así que el segundo se lee aparte, con su propio formateador y
 * **en la zona**, no de UTC: hubo husos con un desplazamiento de segundos enteros
 * (Africa/Monrovia corrió −00:44:30 hasta 1972), y ahí el segundo del reloj de
 * pared no es el de UTC. Antes se truncaba al minuto, y dos instantes que sólo
 * diferían en los segundos abrían el mismo reloj de pared: al guardar, el de
 * atrás se corría hasta el de adelante. Se escribe el segundo sólo cuando no es
 * cero, para dejar igual el campo de los eventos en punto —la inmensa mayoría— y
 * no cambiar la ida y vuelta de siempre.
 *
 * ── La hora que ocurre dos veces ─────────────────────────────────────────────
 *
 * Al terminar el horario de verano un reloj de pared se repite: las 01:30
 * ocurren una vez con el desplazamiento viejo y otra con el nuevo. `civilDe`
 * lee de cada instante su reloj de pared de verdad, pero los dos leen el mismo,
 * y un `<input type="datetime-local">` no tiene dónde anotar cuál de las dos es.
 * Al guardarlo con `TZID`, el servidor resuelve esa hora ambigua por la primera
 * ocurrencia (el desplazamiento previo), como manda la RFC 5545 y como lo hace
 * `instanteDe`: la primera vuelve a su instante; la segunda cae en la primera.
 * Es la ambigüedad del formato, no una fecha perdida por el camino.
 */
export function isoToDateTimePicker(iso: string, zone: string): string {
	const instante = new Date(iso);
	const civil = civilDe(instante, zone);
	const wall = `${civilToDate(civil)}T${pad2(civil.hora)}:${pad2(civil.minuto)}`;
	const segundo = segundoEnZona(instante, zone);
	return segundo === 0 ? wall : `${wall}:${pad2(segundo)}`;
}

/** El año, mes, día, hora, minuto, segundo y zona de un `DATE-TIME` iCalendar. */
interface IcalDateTimeParts {
	civil: Civil;
	segundo: number;
	zone: string;
}

/**
 * Parte un `DATE-TIME` iCalendar ya armado (`AAAAMMDDTHHMMSS`, con `Z` opcional)
 * en su reloj de pared, su segundo y su zona. `null` si no es un `DATE-TIME` —una
 * fecha de todo el día, `AAAAMMDD`, no lo es—. La zona viaja con el valor: `Z` es
 * UTC; si no, el `TZID` (un `DATE-TIME` de `dateTimeToIcal` siempre trae una).
 */
function parseIcalDateTime(date: IcalDate): IcalDateTimeParts | null {
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(date.value);
	if (!match) {
		return null;
	}
	const [, y, mo, d, h, mi, s, utc] = match;
	const zone = utc ? 'UTC' : date.params.find((p) => p.startsWith('TZID='))?.slice('TZID='.length);
	if (!zone) {
		return null;
	}
	return {
		civil: {
			anio: Number(y),
			mes: Number(mo),
			dia: Number(d),
			hora: Number(h),
			minuto: Number(mi),
		},
		segundo: Number(s),
		zone,
	};
}

/**
 * El instante en el que cae una fecha-hora de iCalendar ya armada, resolviendo la
 * zona con `instanteDe`. Devuelve `null` si el valor no es un `DATE-TIME` (una
 * fecha de todo el día, `AAAAMMDD`, no lo es).
 *
 * Sirve para ordenar los extremos de un evento por el instante que **de verdad se
 * guarda**, no por la cadena del reloj de pared (ver `startsBeforeEnd` en
 * `event-form.ts`). `instanteDe` llega al minuto, así que el segundo se suma
 * aparte.
 *
 * ── La hora que se repite ────────────────────────────────────────────────────
 *
 * Al terminar el horario de verano un reloj de pared es ambiguo: ocurre una vez
 * con el desplazamiento viejo y otra con el nuevo. `instanteDe` devuelve **una**
 * de las dos —la que queda del lado en que cae el reloj tomado como UTC, que no
 * es siempre la primera—, porque el formato ya perdió cuál era. No hay que fiarse
 * del instante exacto de un reloj ambiguo: para eso está `icalDateTimeAmbiguous`,
 * que `startsBeforeEnd` usa para no colapsar un rango de esa hora.
 */
export function icalDateTimeToInstant(date: IcalDate): Date | null {
	const parts = parseIcalDateTime(date);
	if (!parts) {
		return null;
	}
	return new Date(instanteDe(parts.civil, parts.zone).getTime() + parts.segundo * 1000);
}

/**
 * Si el reloj de pared de una fecha-hora de iCalendar cae en la hora que se
 * **repite** al terminar el horario de verano: ese minuto ocurre dos veces en su
 * zona, una con cada desplazamiento. `false` para un `DATE-TIME` de una hora que
 * no se repite, para UTC (nunca ambiguo) y para lo que no es un `DATE-TIME`.
 *
 * `instanteDe` da una de las dos ocurrencias; la otra cae cuánto se atrasó el
 * reloj (el desplazamiento de antes de la vuelta menos el de después) más tarde o
 * más temprano en tiempo real. Si alguno de los dos candidatos lee el mismo reloj
 * de pared, el minuto se repite. Se mira a ±2 h del instante —toda vuelta real es
 * de una hora o menos y las transiciones están a meses— para leer el
 * desplazamiento de cada lado; en un adelanto (el hueco de primavera) el atraso
 * sale negativo y no hay repetición.
 */
export function icalDateTimeAmbiguous(date: IcalDate): boolean {
	const parts = parseIcalDateTime(date);
	if (!parts) {
		return false;
	}
	const first = instanteDe(parts.civil, parts.zone);
	const offBefore = desplazamientoDe(new Date(first.getTime() - 2 * 3_600_000), parts.zone);
	const offAfter = desplazamientoDe(new Date(first.getTime() + 2 * 3_600_000), parts.zone);
	const atraso = (offBefore - offAfter) * 60_000;
	if (atraso <= 0) {
		return false;
	}
	for (const otro of [first.getTime() - atraso, first.getTime() + atraso]) {
		const c = civilDe(new Date(otro), parts.zone);
		if (
			c.anio === parts.civil.anio &&
			c.mes === parts.civil.mes &&
			c.dia === parts.civil.dia &&
			c.hora === parts.civil.hora &&
			c.minuto === parts.civil.minuto
		) {
			return true;
		}
	}
	return false;
}

/**
 * Formateadores de segundos ya armados, por zona.
 *
 * `civilDe` no trae el segundo —`Civil` llega al minuto—, así que el segundo se
 * lee con un formateador propio en la zona, para que un desplazamiento histórico
 * de segundos enteros no lo mueva. `Intl.DateTimeFormat` es caro de construir, y
 * esto se llama al abrir el formulario y al arrastrar en la cuadrícula, así que
 * se cachea como en `zona.ts`.
 */
const formateadoresSegundo = new Map<string, Intl.DateTimeFormat>();

/** El segundo del reloj de pared de un instante, leído en la zona. */
function segundoEnZona(instante: Date, zone: string): number {
	let fmt = formateadoresSegundo.get(zone);
	if (!fmt) {
		fmt = new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hourCycle: 'h23',
		});
		formateadoresSegundo.set(zone, fmt);
	}
	const parte = fmt.formatToParts(instante).find((p) => p.type === 'second');
	return Number(parte?.value ?? '0');
}

/** `AAAA-MM-DD` de una fecha civil, para un `<input type="date">`. */
function civilToDate(civil: Civil): string {
	return `${pad4(civil.anio)}-${pad2(civil.mes)}-${pad2(civil.dia)}`;
}
