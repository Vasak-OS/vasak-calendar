/**
 * Del evento de un `.ics` abierto por argumento al formulario de alta, sin nada
 * de Vue. Importar es prellenar: la persona revisa y guarda por el camino de
 * alta de siempre (decisión conservadora 3), así que acá no se escribe nada.
 */

import type { EventFormState } from '@/tools/event-form';
import { isoToDatePicker, isoToDateTimePicker } from '@/tools/ical-date';

/**
 * Dónde va un `.ics` entrante: se abre ya si no hay ningún diálogo abierto, o
 * espera en la cola si lo hay. No se pisa lo que la persona tiene abierto —un
 * evento a medio editar, u otro import—: se abre cuando ese diálogo se cierra.
 */
export function destinoDeImport(dialogoAbierto: boolean): 'abrir' | 'encolar' {
	return dialogoAbierto ? 'encolar' : 'abrir';
}

/** Un evento leído de un `.ics` abierto por argumento (ver el backend `apertura.rs`). */
export interface ImportedEvent {
	uid: string;
	title: string;
	start: string;
	end: string;
	all_day: boolean;
	location: string;
	description: string;
	zone: string;
}

/**
 * Prellena el formulario de alta con un `.ics` importado. El calendario arranca
 * en el primero donde se puede escribir y la persona lo cambia; no se guarda
 * nada hasta que confirma (alta conservadora). Si el `.ics` no traía fin, el fin
 * arranca igual al comienzo —la duración no se interpreta— y la persona lo ajusta.
 */
export function importToFormState(
	ev: ImportedEvent,
	zone: string,
	defaultCalendar: string
): EventFormState {
	const start = ev.all_day
		? isoToDatePicker(ev.start, true, zone)
		: isoToDateTimePicker(ev.start, zone);
	const end = ev.end
		? ev.all_day
			? isoToDatePicker(ev.end, true, zone)
			: isoToDateTimePicker(ev.end, zone)
		: start;
	return {
		summary: ev.title,
		calendar: defaultCalendar,
		allDay: ev.all_day,
		start,
		end,
		// El instante de origen viaja con el formulario para no perder la ocurrencia
		// en la hora que se repite al terminar el horario de verano: el reloj de
		// pared que lleva el campo no anota cuál de las dos es (ver `event-form.ts`).
		// Un evento de todo el día no tiene instante de origen.
		startInstant: ev.all_day ? null : ev.start,
		endInstant: ev.all_day ? null : ev.end || ev.start,
		location: ev.location,
		description: ev.description,
		categories: '',
	};
}
