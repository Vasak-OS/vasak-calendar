/**
 * Del evento de un `.ics` abierto por argumento al formulario de alta, sin nada
 * de Vue. Importar es prellenar: la persona revisa y guarda por el camino de
 * alta de siempre (decisión conservadora 3), así que acá no se escribe nada.
 */

import type { EventFormState } from '@/tools/event-form';
import { isoToDatePicker, isoToDateTimePicker } from '@/tools/ical-date';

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
		location: ev.location,
		description: ev.description,
		categories: '',
	};
}
