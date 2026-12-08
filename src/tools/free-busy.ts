/**
 * Huecos libres de una agenda: dado lo que ya está ocupado, dónde entra algo
 * nuevo.
 *
 * Es la pieza común entre dos cosas que piden lo mismo: colocar los bloques de
 * un objetivo donde no pisen nada (`vasak-calendar#10`, Fase 2) y, más adelante,
 * «cuándo estamos libres los dos». Por eso vive aparte de `goals.ts` y es
 * **puro**: trabaja con minutos de pared, sin tocar `invoke` ni Vue, y se prueba
 * sin montar nada.
 *
 * Todo lo de acá son **minutos de pared desde la medianoche** de un día (0..1440)
 * en una zona dada, no instantes: es el mismo marco en el que se escribe un
 * bloque (ver `ical-date.ts`, que guarda la hora de pared tal cual). Dos
 * intervalos del mismo día civil en la misma zona se comparan directo.
 */

import type { CalendarEvent } from '@/tools/mes';
import { civilDe, claveCivil } from '@/tools/zona';

/** Un intervalo `[from, to)` en minutos de pared desde la medianoche. */
export interface Interval {
	from: number;
	to: number;
}

/**
 * El primer hueco de al menos `minutes` dentro de `[windowFrom, windowTo)` que no
 * pisa ninguno de los intervalos `busy`. Devuelve el minuto en que empieza, o
 * `null` si no entra. `busy` no necesita venir ordenado ni recortado a la
 * ventana; los intervalos que se solapan se tratan juntos.
 */
export function firstFreeSlot(
	busy: Interval[],
	windowFrom: number,
	windowTo: number,
	minutes: number
): number | null {
	if (windowTo - windowFrom < minutes) {
		return null;
	}
	const dentro = busy
		.map((b) => ({ from: Math.max(b.from, windowFrom), to: Math.min(b.to, windowTo) }))
		.filter((b) => b.to > b.from)
		.sort((a, b) => a.from - b.from);
	let cursor = windowFrom;
	for (const b of dentro) {
		if (b.from - cursor >= minutes) {
			return cursor;
		}
		// Un intervalo contenido en otro más largo no debe correr el cursor hacia
		// atrás: por eso el `max`.
		cursor = Math.max(cursor, b.to);
		if (cursor + minutes > windowTo) {
			return null;
		}
	}
	return cursor + minutes <= windowTo ? cursor : null;
}

/**
 * Lo que ocupan los eventos en un día, como intervalos de minutos de pared en la
 * zona de la agenda. Los eventos de todo-el-día **no cuentan**: no reservan horas
 * (y la plantilla del objetivo es justamente un all-day). Un evento que cruza la
 * medianoche se recorta al día: lo que viene de ayer arranca en 0, lo que sigue
 * mañana termina en 1440.
 */
export function busyMinutesOnDay(events: CalendarEvent[], day: string, zone: string): Interval[] {
	const res: Interval[] = [];
	for (const e of events) {
		if (e.all_day) {
			continue;
		}
		const inicio = civilDe(new Date(e.start), zone);
		const fin = civilDe(new Date(e.end), zone);
		const diaInicio = claveCivil(inicio);
		const diaFin = claveCivil(fin);
		if (diaInicio > day || diaFin < day) {
			continue; // no toca este día
		}
		const from = diaInicio < day ? 0 : inicio.hora * 60 + inicio.minuto;
		const to = diaFin > day ? 1440 : fin.hora * 60 + fin.minuto;
		if (to > from) {
			res.push({ from, to });
		}
	}
	return res;
}
