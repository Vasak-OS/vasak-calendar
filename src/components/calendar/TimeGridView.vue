<script lang="ts" setup>
/**
 * La grilla horaria de día, N días y semana: un eje de horas a la izquierda, una
 * columna por día y cada evento como un bloque que ocupa de su comienzo a su
 * fin. Es la vista de la ventana ancha; con la angosta queda `ColumnsView`
 * (la lista por día), igual que el mes con `MonthGrid` y `MonthAgenda`.
 *
 * Todo lo que dice o posiciona una hora sale de la zona de la agenda (`zone`),
 * nunca del reloj del sistema: la cuenta está en `tools/time-grid.ts`. Los
 * eventos de todo el día van en una franja arriba, y la línea de «ahora» se
 * dibuja en la columna de hoy, también en esa zona.
 *
 * Un bloque con ETag se arrastra para moverlo (también a otro día) y se estira
 * por su borde de abajo, con pointer events (no HTML5 drag-and-drop, que no
 * anda bien en WebKitGTK ni con el tacto). La geometría y el parche viven en
 * `tools/time-grid.ts`; acá sólo se sigue el puntero y, al soltar, se emite
 * `change` con el comienzo y el fin nuevos. Un toque sin pasar `DRAG_THRESHOLD_PX`
 * sigue abriendo el evento. Los de todo el día no se arrastran todavía.
 */
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import { Panel, ThemeIcon } from '@vasakgroup/vue-libvasak';
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import DayColumnHeader from '@/components/calendar/DayColumnHeader.vue';
import EventLabel from '@/components/calendar/EventLabel.vue';
import SyncBadge from '@/components/calendar/SyncBadge.vue';
import type { Task } from '@/composables/use-tasks';
import { eventSpanOn } from '@/tools/agenda';
import { markColor } from '@/tools/event-categories';
import { interpolar } from '@/tools/interpolar';
import type { CalendarEvent } from '@/tools/mes';
import { taskAccessibleDescription, taskTime, taskTitle } from '@/tools/task-display';
import {
	datedTasksOf,
	draggedTaskMinute,
	isTaskSlotDraggable,
	taskDueMinutes,
	taskSlotPicker,
} from '@/tools/task-grid';
import {
	allDayOf,
	type DragMode,
	draggedValues,
	dragRange,
	eventRangeOn,
	isDraggableOn,
	MINUTES_PER_DAY,
	type MinuteRange,
	minutesOfDay,
	type PlacedEvent,
	packLanes,
} from '@/tools/time-grid';
import type { DayRangeProps } from '@/tools/views';
import { civilDe, claveCivil } from '@/tools/zona';

const props = defineProps<
	DayRangeProps & {
		/** Las tareas que vencen en el rango, para dibujarlas como marcador de vencimiento. */
		tasks?: Task[];
	}
>();
const emit = defineEmits<{
	open: [event: CalendarEvent];
	/** Un bloque de objetivo marcado o desmarcado hecho. */
	goalDone: [event: CalendarEvent, done: boolean];
	/** Un evento movido o estirado: valores de comienzo y fin como los del formulario. */
	change: [value: { event: CalendarEvent; start: string; end: string | null }];
	/** Una tarea a la que se le reservó o movió el rato: el nuevo vencimiento como el del formulario. */
	taskChange: [value: { task: Task; picker: string }];
}>();

const { t, locale } = useI18n();

/** Un píxel por minuto: una hora son 60 px y el día entero 1440. */
const PX_PER_MINUTE = 1;
/** Alto mínimo de un bloque, para que uno corto se pueda tocar (32 px). */
const MIN_BLOCK_PX = 32;
/** A qué hora arranca el scroll: lo que se mira casi siempre es la jornada. */
const FIRST_VISIBLE_HOUR = 8;
/** Cuánto hay que mover el puntero para que un toque pase a ser un arrastre. */
const DRAG_THRESHOLD_PX = 4;

const hours = Array.from({ length: 24 }, (_, hour) => hour);
const bodyHeight = { height: `${MINUTES_PER_DAY * PX_PER_MINUTE}px` };

const timeFormat = computed(
	() =>
		new Intl.DateTimeFormat(locale.value, {
			hour: '2-digit',
			minute: '2-digit',
			timeZone: props.zone,
		})
);
// La etiqueta del eje es una hora de reloj sin zona: se formatea en UTC para que
// «9» diga 9 sea cual sea la zona del sistema.
const axisFormat = computed(
	() =>
		new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
);
const fullDayFormat = computed(
	() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'full', timeZone: props.zone })
);

function axisLabel(minutes: number): string {
	return axisFormat.value.format(new Date(Date.UTC(2000, 0, 1, 0, minutes)));
}

const columns = computed(() => ({
	gridTemplateColumns: `repeat(${Math.max(props.days.length, 1)}, minmax(0, 1fr))`,
}));

/** Un marcador de vencimiento de una tarea en la columna de un día. */
interface TaskMarker {
	task: Task;
	/** El minuto del día en que vence (0 a 1440). */
	minute: number;
}

/** El marcador de una tarea ya ubicado en una sub-columna, al lado de los eventos. */
interface PlacedTask extends TaskMarker {
	/** La sub-columna que comparte con los eventos de esa hora, desde 0. */
	column: number;
	/** En cuántas sub-columnas se reparte su grupo: el ancho es `1 / columns`. */
	columns: number;
}

/** Lo que se pisa en la grilla: un evento (un tramo) o el marcador de una tarea (un punto). */
type Cell = { event: CalendarEvent } | { marker: TaskMarker };

/** Cada día con sus bloques y marcadores ubicados juntos, su franja de todo el día y sus tareas. */
const columnsData = computed(() =>
	props.days.map((day) => {
		const events = props.eventsOf(day.clave);
		const tasks = props.tasks ? datedTasksOf(props.tasks, day.clave, props.zone) : [];
		const minGap = MIN_BLOCK_PX / PX_PER_MINUTE;
		const allDayTasks: Task[] = [];
		const cells: { item: Cell; startMin: number; endMin: number }[] = [];
		for (const event of events) {
			const range = eventRangeOn(event, day.clave, props.zone, minGap);
			if (range) cells.push({ item: { event }, ...range });
		}
		for (const task of tasks) {
			const minute = taskDueMinutes(task, props.zone);
			if (minute === null) {
				allDayTasks.push(task);
			} else {
				// Un marcador es un punto; se le da el alto mínimo para repartirlo en
				// una sub-columna junto a los eventos de esa hora y que no se tapen.
				cells.push({
					item: { marker: { task, minute } },
					startMin: minute,
					endMin: Math.min(minute + minGap, MINUTES_PER_DAY),
				});
			}
		}
		// Eventos y marcadores se reparten en las MISMAS sub-columnas: una tarea y
		// un evento a la misma hora caen lado a lado, no uno sobre el control del otro.
		const placed: PlacedEvent[] = [];
		const markers: PlacedTask[] = [];
		for (const l of packLanes(cells)) {
			if ('event' in l.item) {
				placed.push({
					event: l.item.event,
					startMin: l.startMin,
					endMin: l.endMin,
					column: l.column,
					columns: l.columns,
				});
			} else {
				markers.push({ ...l.item.marker, column: l.column, columns: l.columns });
			}
		}
		return { day, allDay: allDayOf(events, day.clave, props.zone), allDayTasks, markers, placed };
	})
);

function titleOf(event: CalendarEvent): string {
	return event.title.trim() || t('calendario.sinTitulo');
}

/** La hora de un evento ese día, entera, según qué parte cae ahí. */
function timeOf(event: CalendarEvent, dayKey: string): string {
	const span = eventSpanOn(event, dayKey, props.zone);
	const time = timeFormat.value;
	switch (span.kind) {
		case 'range':
			return interpolar(t('agenda.range'), time.format(span.start), time.format(span.end));
		case 'from':
			return interpolar(t('agenda.from'), time.format(span.start));
		case 'at':
			return time.format(span.start);
		case 'until':
			return interpolar(t('agenda.until'), time.format(span.end));
		default:
			return t('calendario.todoElDia');
	}
}

function descriptionOf(event: CalendarEvent, dayKey: string): string {
	const base = interpolar(t('calendario.eventosDelDia'), timeOf(event, dayKey), titleOf(event));
	return event.zone && event.zone !== props.zone
		? `${base} — ${interpolar(t('calendario.escritoEn'), event.zone)}`
		: base;
}

function blockStyle(p: { startMin: number; endMin: number; column: number; columns: number }) {
	return {
		top: `${p.startMin * PX_PER_MINUTE}px`,
		height: `${(p.endMin - p.startMin) * PX_PER_MINUTE}px`,
		left: `${(p.column / p.columns) * 100}%`,
		width: `${100 / p.columns}%`,
	};
}

/** El arrastre en curso: qué bloque, en qué modo y a dónde va la vista previa. */
interface Drag {
	p: PlacedEvent;
	dayKey: string;
	mode: DragMode;
	x: number;
	y: number;
	moved: boolean;
	/** La columna y el tramo donde cae ahora. */
	target: { dayKey: string; range: MinuteRange };
}
const drag = shallowRef<Drag | null>(null);
const columnsEl = ref<HTMLElement | null>(null);
// El click que sigue a un arrastre no tiene que abrir el evento.
let suppressClick = false;

const draggable = (p: PlacedEvent, dayKey: string) => isDraggableOn(p.event, dayKey, props.zone);

function startDrag(e: PointerEvent, p: PlacedEvent, dayKey: string, mode: DragMode) {
	if (e.button !== 0 || !draggable(p, dayKey)) return;
	(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	drag.value = {
		p,
		dayKey,
		mode,
		x: e.clientX,
		y: e.clientY,
		moved: false,
		target: { dayKey, range: p },
	};
}

/** La columna bajo el puntero, para mover de día. */
function dayUnder(clientX: number, fallback: string): string {
	const box = columnsEl.value?.getBoundingClientRect();
	if (!box || box.width === 0) return fallback;
	const index = Math.floor(((clientX - box.left) / box.width) * props.days.length);
	return props.days[Math.min(Math.max(index, 0), props.days.length - 1)].clave;
}

function moveDrag(e: PointerEvent) {
	const d = drag.value;
	if (!d) return;
	const dy = e.clientY - d.y;
	const moved = d.moved || Math.hypot(e.clientX - d.x, dy) >= DRAG_THRESHOLD_PX;
	if (!moved) return;
	drag.value = {
		...d,
		moved,
		target: {
			dayKey: d.mode === 'move' ? dayUnder(e.clientX, d.dayKey) : d.dayKey,
			range: dragRange(d.mode, d.p, dy / PX_PER_MINUTE),
		},
	};
}

function endDrag(commit: boolean) {
	const d = drag.value;
	drag.value = null;
	if (!d?.moved) return;
	suppressClick = true;
	setTimeout(() => {
		suppressClick = false;
	}, 0);
	const { dayKey, range } = d.target;
	if (
		!commit ||
		(dayKey === d.dayKey && range.startMin === d.p.startMin && range.endMin === d.p.endMin)
	) {
		return;
	}
	emit('change', {
		event: d.p.event,
		...draggedValues(d.mode, d.p.event, props.zone, dayKey, range),
	});
}

function onBlockClick(event: CalendarEvent) {
	if (!suppressClick) emit('open', event);
}

/** La vista previa: el tramo nuevo, sólo en la columna donde cae. */
const ghostOn = (dayKey: string) =>
	drag.value?.moved && drag.value.target.dayKey === dayKey ? drag.value : null;

// ── Las tareas: su marcador de vencimiento y reservarle o moverle el rato ────

// El título, la hora y el texto accesible son los mismos que en la grilla del
// mes: viven en `task-display.ts` para no duplicarlos.
const taskTitleOf = (task: Task) => taskTitle(task, t);
const taskTimeOf = (task: Task) => taskTime(task, t, timeFormat.value);
const taskDescriptionOf = (task: Task) => taskAccessibleDescription(task, t, timeFormat.value);

/**
 * Dónde va el marcador: un punto a su minuto, no un bloque; con un piso tocable,
 * y en su sub-columna cuando comparte la hora con otra tarea.
 */
const markerStyle = (m: PlacedTask) => ({
	top: `${m.minute * PX_PER_MINUTE}px`,
	minHeight: `${MIN_BLOCK_PX}px`,
	left: `${(m.column / m.columns) * 100}%`,
	width: `${100 / m.columns}%`,
});

/** El arrastre de un marcador de tarea: a qué minuto y a qué columna va. */
interface TaskDrag {
	m: TaskMarker;
	dayKey: string;
	x: number;
	y: number;
	moved: boolean;
	target: { dayKey: string; minute: number };
}
const taskDrag = shallowRef<TaskDrag | null>(null);

const taskDraggable = (task: Task) => isTaskSlotDraggable(task, props.zone);

function startTaskDrag(e: PointerEvent, m: TaskMarker, dayKey: string) {
	if (e.button !== 0 || !taskDraggable(m.task)) return;
	(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
	taskDrag.value = {
		m,
		dayKey,
		x: e.clientX,
		y: e.clientY,
		moved: false,
		target: { dayKey, minute: m.minute },
	};
}

function moveTaskDrag(e: PointerEvent) {
	const d = taskDrag.value;
	if (!d) return;
	const dy = e.clientY - d.y;
	const moved = d.moved || Math.hypot(e.clientX - d.x, dy) >= DRAG_THRESHOLD_PX;
	if (!moved) return;
	taskDrag.value = {
		...d,
		moved,
		target: {
			dayKey: dayUnder(e.clientX, d.dayKey),
			minute: draggedTaskMinute(d.m.minute, dy / PX_PER_MINUTE),
		},
	};
}

function endTaskDrag(commit: boolean) {
	const d = taskDrag.value;
	taskDrag.value = null;
	if (!d?.moved) return;
	suppressClick = true;
	setTimeout(() => {
		suppressClick = false;
	}, 0);
	const { dayKey, minute } = d.target;
	if (!commit || (dayKey === d.dayKey && minute === d.m.minute)) return;
	emit('taskChange', { task: d.m.task, picker: taskSlotPicker(dayKey, minute) });
}

/** La vista previa del marcador: el minuto nuevo, sólo en la columna donde cae. */
const taskGhostOn = (dayKey: string) =>
	taskDrag.value?.moved && taskDrag.value.target.dayKey === dayKey ? taskDrag.value : null;

// «Ahora», en la zona de la agenda. Se refresca cada minuto.
const now = ref(new Date());
const todayKey = computed(() => claveCivil(civilDe(now.value, props.zone)));
const nowTop = computed(() => `${minutesOfDay(now.value, props.zone) * PX_PER_MINUTE}px`);
let timer: ReturnType<typeof setInterval> | undefined;

const scroller = ref<HTMLElement | null>(null);
let desplazada = false;
let observer: ResizeObserver | null = null;

/**
 * Lleva el scroll a la primera hora visible, una sola vez y sólo cuando la
 * grilla ya tiene alto. Con `WIDE_ONLY` la grilla puede estar oculta al montar
 * (`display:none`, alto 0), y `scrollTop` sobre algo sin alto no hace nada; en
 * WebKitGTK ni `resize` ni `matchMedia` avisan de que se volvió visible, así que
 * lo escucha un `ResizeObserver` sobre el propio desplazador.
 */
function desplazarAlInicio(): void {
	const el = scroller.value;
	if (!el || desplazada || el.clientHeight === 0) return;
	el.scrollTop = FIRST_VISIBLE_HOUR * 60 * PX_PER_MINUTE;
	desplazada = true;
	observer?.disconnect();
}

onMounted(() => {
	desplazarAlInicio();
	if (scroller.value && !desplazada) {
		observer = new ResizeObserver(() => desplazarAlInicio());
		observer.observe(scroller.value);
	}
	timer = setInterval(() => {
		now.value = new Date();
	}, 60_000);
});
onUnmounted(() => {
	clearInterval(timer);
	observer?.disconnect();
});

// El scroll se reserva siempre: así la cabecera y el cuerpo miden lo mismo.
const gutter = { scrollbarGutter: 'stable' };
</script>

<template>
  <Panel padding="none" class="min-h-0 flex-1 overflow-hidden">
    <div class="flex h-full min-h-0 flex-col" data-testid="time-grid">
      <!-- Cabecera: el día y, si alguno lo tiene, la franja de todo el día. -->
      <div class="shrink-0 overflow-y-hidden border-ui-line-weak border-b" :style="gutter">
        <div class="flex">
          <div class="w-12 shrink-0"></div>
          <div class="grid min-w-0 flex-1" :style="columns">
            <div
              v-for="{ day, allDay, allDayTasks } in columnsData"
              :key="day.clave"
              role="group"
              class="flex min-w-0 flex-col gap-1 border-ui-line-weak border-l p-1"
              :data-day="day.clave"
              :aria-current="day.clave === todayKey ? 'date' : undefined"
              :aria-label="fullDayFormat.format(day.fecha)">
              <div class="flex items-center justify-center gap-1">
                <DayColumnHeader
                  :fecha="day.fecha"
                  :is-today="day.clave === todayKey"
                  :zone="zone" />
              </div>
              <button
                v-for="event in allDay"
                :key="`${event.uid}-${event.start}`"
                type="button"
                class="flex min-h-8 min-w-0 items-center gap-1 rounded-corner-xs bg-ui-surface/60 px-1 text-left text-xs"
                :title="descriptionOf(event, day.clave)"
                :aria-label="descriptionOf(event, day.clave)"
                data-testid="all-day-event"
                @click="emit('open', event)">
                <span
                  class="h-3 w-1 shrink-0 rounded-corner-full"
                  :style="{ backgroundColor: markColor(event) ?? 'var(--color-primary)' }"
                  aria-hidden="true"></span>
                <EventLabel :event="event" :zone="zone" />
              </button>
              <!-- Las tareas que vencen ese día sin hora: con borde punteado y el
                   icono de «hecho», para que se lean como tarea y no como un
                   evento de todo el día. -->
              <div
                v-for="task in allDayTasks"
                :key="`task-${task.task_id}`"
                class="flex min-h-8 min-w-0 items-center gap-1 rounded-corner-xs border border-ui-line-weak border-dashed px-1 text-tx-muted text-xs"
                :title="taskDescriptionOf(task)"
                data-testid="all-day-task">
                <!-- El nombre accesible va en texto oculto, no en `aria-label`:
                     un `div` tiene rol genérico y no se nombra con `aria-label`. -->
                <span class="sr-only">{{ taskDescriptionOf(task) }}</span>
                <ThemeIcon name="object-select" type="symbol" :size="12" alt="" />
                <span class="truncate" :class="{ 'line-through': task.done }" aria-hidden="true">
                  {{ taskTitleOf(task) }}
                </span>
                <SyncBadge :event="task" compact />
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Cuerpo: el eje de horas y las columnas, con scroll vertical. -->
      <div ref="scroller" class="min-h-0 flex-1 overflow-y-auto" :style="gutter">
        <div class="flex" :style="bodyHeight">
          <div class="relative w-12 shrink-0" aria-hidden="true">
            <span
              v-for="hour in hours.slice(1)"
              :key="hour"
              class="-translate-y-1/2 absolute right-1 text-label-xs text-tx-muted tabular-nums"
              :style="{ top: `${hour * 60 * PX_PER_MINUTE}px` }">
              {{ axisLabel(hour * 60) }}
            </span>
          </div>
          <div class="relative min-w-0 flex-1">
            <div class="absolute inset-0" aria-hidden="true">
              <div
                v-for="hour in hours.slice(1)"
                :key="hour"
                class="absolute inset-x-0 border-ui-line-weak border-t"
                :style="{ top: `${hour * 60 * PX_PER_MINUTE}px` }"></div>
            </div>
            <div ref="columnsEl" class="grid h-full" :style="columns">
              <div
                v-for="{ day, placed, markers } in columnsData"
                :key="day.clave"
                role="group"
                class="relative min-w-0 border-ui-line-weak border-l"
                :data-day-column="day.clave"
                :aria-label="fullDayFormat.format(day.fecha)">
                <button
                  v-for="p in placed"
                  :key="`${p.event.uid}-${p.event.start}`"
                  type="button"
                  class="absolute flex min-w-0 flex-col overflow-hidden rounded-corner-xs border border-ui-line bg-ui-surface px-1 text-left text-xs"
                  :class="[
                    draggable(p, day.clave) ? 'cursor-move touch-none' : 'cursor-not-allowed',
                    drag?.moved && drag.p === p ? 'opacity-40' : '',
                    p.event.goal && p.event.goal_done ? 'opacity-60' : '',
                  ]"
                  :style="blockStyle(p)"
                  :title="descriptionOf(p.event, day.clave)"
                  :aria-label="descriptionOf(p.event, day.clave)"
                  data-testid="time-block"
                  @pointerdown="startDrag($event, p, day.clave, 'move')"
                  @pointermove="moveDrag"
                  @pointerup="endDrag(true)"
                  @pointercancel="endDrag(false)"
                  @click="onBlockClick(p.event)">
                  <!-- El color del calendario es dato del servidor: va como marca
                       al costado, nunca de fondo. Sin color, el acento. -->
                  <span
                    class="absolute inset-y-0 left-0 w-1"
                    :style="{ backgroundColor: markColor(p.event) ?? 'var(--color-primary)' }"
                    aria-hidden="true"
                    data-testid="event-color"></span>
                  <span class="flex min-w-0 items-center gap-1 pl-1" aria-hidden="true">
                    <EventLabel :event="p.event" :zone="zone" bold />
                  </span>
                  <span class="truncate pl-1 text-tx-muted tabular-nums" aria-hidden="true">
                    {{ timeOf(p.event, day.clave) }}
                  </span>
                  <!-- La manija del borde de abajo: estira el fin. -->
                  <span
                    v-if="draggable(p, day.clave)"
                    class="absolute inset-x-0 bottom-0 h-2 cursor-ns-resize"
                    aria-hidden="true"
                    data-testid="resize-handle"
                    @pointerdown.stop="startDrag($event, p, day.clave, 'resize')"></span>
                </button>
                <!-- «Hecho» de un bloque de objetivo: hermano del bloque (un botón no
                     va dentro de otro) sobre su misma caja, que no intercepta el
                     puntero salvo en el control. Sin ETag, en pausa como el resto. -->
                <div
                  v-for="p in placed.filter((q) => q.event.goal)"
                  :key="`done-${p.event.uid}-${p.event.start}`"
                  class="pointer-events-none absolute z-10 flex items-start justify-end"
                  :style="blockStyle(p)">
                  <button
                    type="button"
                    class="pointer-events-auto flex h-8 w-8 shrink-0 items-center justify-center text-tx-main transition-colors duration-150 ease-in-out focus-visible:outline-2 focus-visible:outline-ui-focus enabled:hover:bg-ui-hover disabled:cursor-not-allowed disabled:opacity-50"
                    :disabled="!p.event.etag"
                    :aria-pressed="!!p.event.goal_done"
                    :aria-label="p.event.goal_done ? t('objetivo.deshacer') : t('objetivo.marcarHecho')"
                    :title="p.event.goal_done ? t('objetivo.deshacer') : t('objetivo.marcarHecho')"
                    data-testid="goal-done"
                    @click.stop="emit('goalDone', p.event, !p.event.goal_done)">
                    <span
                      class="flex h-4 w-4 items-center justify-center rounded-corner-full border"
                      :class="p.event.goal_done ? 'border-primary bg-primary/30' : 'border-ui-line'">
                      <ThemeIcon v-if="p.event.goal_done" name="object-select" type="symbol" :size="12" alt="" />
                    </span>
                  </button>
                </div>
                <!-- La vista previa del arrastre, con el mismo paso que se va a guardar. -->
                <div
                  v-if="ghostOn(day.clave)"
                  class="pointer-events-none absolute z-10 overflow-hidden rounded-corner-xs border border-primary bg-primary/30 px-1 text-xs tabular-nums"
                  :style="blockStyle({ ...ghostOn(day.clave)!.target.range, column: 0, columns: 1 })"
                  aria-hidden="true"
                  data-testid="drag-ghost">
                  {{ axisLabel(ghostOn(day.clave)!.target.range.startMin) }}
                  – {{ axisLabel(ghostOn(day.clave)!.target.range.endMin % MINUTES_PER_DAY) }}
                </div>
                <!-- El marcador de vencimiento de una tarea con hora: un punto en
                     el tiempo, con borde punteado y el icono de «hecho», no un
                     bloque lleno como un evento. Con ETag se arrastra para
                     reservarle o moverle el rato (también a otro día); al soltar
                     se emite `taskChange` con el vencimiento nuevo. -->
                <div
                  v-for="m in markers"
                  :key="`task-${m.task.task_id}`"
                  class="absolute flex min-w-0 items-center gap-1 overflow-hidden rounded-corner-xs border border-ui-line border-dashed bg-ui-surface px-1 text-tx-muted text-xs"
                  :class="[
                    taskDraggable(m.task) ? 'cursor-move touch-none' : 'cursor-not-allowed',
                    taskDrag?.moved && taskDrag.m === m ? 'opacity-40' : '',
                  ]"
                  :style="markerStyle(m)"
                  :title="taskDescriptionOf(m.task)"
                  data-testid="task-marker"
                  @pointerdown="startTaskDrag($event, m, day.clave)"
                  @pointermove="moveTaskDrag"
                  @pointerup="endTaskDrag(true)"
                  @pointercancel="endTaskDrag(false)">
                  <!-- El nombre accesible va en texto oculto, no en `aria-label`:
                       un `div` tiene rol genérico y no se nombra con `aria-label`;
                       los lectores de pantalla lo leen del texto, como en el mes. -->
                  <span class="sr-only">{{ taskDescriptionOf(m.task) }}</span>
                  <ThemeIcon name="object-select" type="symbol" :size="12" alt="" />
                  <span class="shrink-0 tabular-nums" aria-hidden="true">{{ taskTimeOf(m.task) }}</span>
                  <span class="truncate" :class="{ 'line-through': m.task.done }" aria-hidden="true">
                    {{ taskTitleOf(m.task) }}
                  </span>
                  <SyncBadge :event="m.task" compact />
                </div>
                <!-- La vista previa del marcador al arrastrarlo, al minuto donde cae. -->
                <div
                  v-if="taskGhostOn(day.clave)"
                  class="pointer-events-none absolute inset-x-0 z-10 flex items-center rounded-corner-xs border border-primary border-dashed bg-primary/30 px-1 text-xs tabular-nums"
                  :style="{ top: `${taskGhostOn(day.clave)!.target.minute * PX_PER_MINUTE}px`, minHeight: `${MIN_BLOCK_PX}px` }"
                  aria-hidden="true"
                  data-testid="task-drag-ghost">
                  {{ axisLabel(taskGhostOn(day.clave)!.target.minute % MINUTES_PER_DAY) }}
                </div>
                <!-- La línea de «ahora», sólo en la columna de hoy. -->
                <div
                  v-if="day.clave === todayKey"
                  class="pointer-events-none absolute inset-x-0 h-0.5 bg-primary"
                  :style="{ top: nowTop }"
                  aria-hidden="true"
                  data-testid="now-line"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Panel>
</template>
