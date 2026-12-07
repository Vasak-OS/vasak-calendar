/**
 * Cómo se muestra una tarea en la lista: el texto del vencimiento y si ya pasó.
 *
 * Va aparte y sin nada de Vue porque es lo mismo que en `mes.ts` —una fecha leída
 * en la zona equivocada cae un día de lugar y no se nota—, y acá se prueba sin
 * montar nada. El vencimiento llega en ISO 8601 (UTC) desde el almacén; se lee en
 * la zona de la agenda, salvo el de todo-el-día, que se lee en UTC (el almacén lo
 * guarda como la medianoche UTC de ese día, y leerlo en otra zona lo correría,
 * igual que en `ical-date.ts`).
 *
 * El título, la hora y el texto accesible de una tarea en la grilla viven acá y
 * no en cada componente: la grilla del mes y la horaria los dibujan igual, y
 * duplicarlos deja que uno diverja del otro (y dispara la duplicación de Sonar).
 * Reciben la función de traducción y el formateador de hora del componente para
 * no arrastrar Vue ni i18n a este módulo.
 */

import type { Task } from '@/composables/use-tasks';
import { interpolar } from '@/tools/interpolar';

/** La función de traducción del componente (`useI18n().t`). */
type Translate = (key: string) => string;

/** El título visible de una tarea, o un marcador si viene vacío. */
export function taskTitle(task: Task, t: Translate): string {
	return task.title.trim() || t('tareas.sinTitulo');
}

/** La hora del vencimiento para mostrar, o «todo el día» si no la tiene. */
export function taskTime(task: Task, t: Translate, timeFormat: Intl.DateTimeFormat): string {
	return task.all_day ? t('calendario.todoElDia') : timeFormat.format(new Date(task.due as string));
}

/**
 * Lo que lee un lector de pantalla en una tarea: que lo es, cuándo vence, su
 * título y, si está completada, que lo está. El tachado del título es visual y
 * va `aria-hidden`, así que el estado «completada» tiene que ir en este texto o
 * no llega.
 */
export function taskAccessibleDescription(
	task: Task,
	t: Translate,
	timeFormat: Intl.DateTimeFormat
): string {
	const clave = task.done ? 'calendario.tareaVenceHecha' : 'calendario.tareaVence';
	return interpolar(t(clave), taskTime(task, t, timeFormat), taskTitle(task, t));
}

/**
 * El vencimiento en una forma corta para la lista, en el idioma y la zona de la
 * agenda. Un día entero sale sólo con la fecha; con hora, fecha y hora. Vacío si
 * la tarea no tiene vencimiento o la fecha no se entiende.
 */
export function formatDue(
	due: string | null | undefined,
	allDay: boolean,
	zone: string,
	locale: string
): string {
	if (!due) {
		return '';
	}
	const date = new Date(due);
	if (Number.isNaN(date.getTime())) {
		return '';
	}
	const options: Intl.DateTimeFormatOptions = allDay
		? { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }
		: {
				timeZone: zone,
				day: 'numeric',
				month: 'short',
				year: 'numeric',
				hour: '2-digit',
				minute: '2-digit',
			};
	return new Intl.DateTimeFormat(locale, options).format(date);
}

/**
 * Si el vencimiento ya pasó, comparado con `now`. Una tarea terminada nunca está
 * vencida: ya se hizo. El de todo-el-día vence al **terminar** el día (su
 * medianoche UTC siguiente), no al empezar, para no marcar en rojo algo que
 * todavía se puede hacer hoy.
 */
export function isOverdue(
	due: string | null | undefined,
	allDay: boolean,
	done: boolean,
	now: Date = new Date()
): boolean {
	if (done || !due) {
		return false;
	}
	const date = new Date(due);
	if (Number.isNaN(date.getTime())) {
		return false;
	}
	const limit = allDay ? new Date(date.getTime() + 86_400_000) : date;
	return limit.getTime() < now.getTime();
}
