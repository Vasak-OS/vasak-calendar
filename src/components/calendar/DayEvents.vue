<script lang="ts" setup>
/**
 * Los eventos de **un** día, como lista, con la hora entera y en la zona de la
 * agenda.
 *
 * Es la pieza común de todo lo que muestra los eventos de un día —la agenda del
 * mes, la agenda como vista, y las columnas de día, N días y semana—: así todas
 * dicen la hora igual, con `eventSpanOn` (`tools/agenda.ts`), que ya resuelve lo
 * que se equivoca en silencio (qué hora decir de algo que no empieza ni termina
 * ese día, una guardia de las 22 a las 6). No se usa el `EventList` de la
 * librería acá porque no mira `timeZone`: con una zona ajena elegida diría las
 * horas con el reloj del sistema, que es justo lo que esta app existe para no
 * hacer.
 */
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import { ListGroup, ListRow, StatusDot, ThemeIcon } from '@vasakgroup/vue-libvasak';
import { computed } from 'vue';
import EventMarks from '@/components/calendar/EventMarks.vue';
import SyncBadge from '@/components/calendar/SyncBadge.vue';
import { eventSpanOn } from '@/tools/agenda';
import { markColor } from '@/tools/event-categories';
import { interpolar } from '@/tools/interpolar';
import { type CalendarEvent, isConflict, isPending } from '@/tools/mes';

const props = withDefaults(
	defineProps<{
		events: CalendarEvent[];
		/** El día que se muestra, `AAAA-MM-DD`: lo que decide qué hora decir. */
		dayKey: string;
		/** En qué zona se está mirando la agenda. Todo lo que dice una hora la usa. */
		zone: string;
		/** Qué decir cuando el día no tiene nada. */
		emptyLabel?: string;
		/** Mostrar el botón de marcar hecho en los bloques de objetivo. */
		goalToggle?: boolean;
	}>(),
	{ emptyLabel: undefined, goalToggle: false }
);

const emit = defineEmits<{
	/** La persona tocó un evento, para verlo o borrarlo. */
	open: [event: CalendarEvent];
	/** Marcar o desmarcar hecho un bloque de objetivo. */
	goalDone: [event: CalendarEvent, done: boolean];
}>();

const { t, locale } = useI18n();

const emptyText = computed(() => props.emptyLabel ?? t('calendario.sinEventos'));

const timeFormat = computed(
	() =>
		new Intl.DateTimeFormat(locale.value, {
			hour: '2-digit',
			minute: '2-digit',
			timeZone: props.zone,
		})
);

function titleOf(event: CalendarEvent): string {
	return event.title.trim() || t('calendario.sinTitulo');
}

/** La hora de un evento ese día, enteramente, según qué parte cae ahí. */
function timeOf(event: CalendarEvent): string {
	const span = eventSpanOn(event, props.dayKey, props.zone);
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

function hasMarks(event: CalendarEvent): boolean {
	return event.recurring || (!!event.zone && event.zone !== props.zone);
}

/** Si la fila lleva el botón de marcar hecho: es un bloque de objetivo y se pidió. */
function hasGoalToggle(event: CalendarEvent): boolean {
	return props.goalToggle && !!event.goal;
}

/** Si la fila lleva algo en el costado: las marcas, el badge o el botón de hecho. */
function hasTrailing(event: CalendarEvent): boolean {
	return hasMarks(event) || isPending(event) || isConflict(event) || hasGoalToggle(event);
}
</script>

<template>
  <ListGroup>
    <ListRow v-if="events.length === 0" :title="emptyText" />
    <ListRow
      v-for="event in events"
      :key="`${event.uid}-${event.start}`"
      role="button"
      :title="titleOf(event)"
      :description="timeOf(event)"
      @click="emit('open', event)">
      <!-- El color del calendario es **dato** del servidor, no un color del
           esquema: va por la propiedad del punto, que lo pone en una variable y
           le da el canto que lo hace visible sobre cualquier fondo. Sin color,
           el acento. -->
      <template #leading>
        <StatusDot size="md" tone="accent" :color="markColor(event) ?? undefined" />
      </template>
      <template v-if="hasTrailing(event)" #trailing>
        <div class="flex min-w-0 items-center gap-1">
          <EventMarks v-if="hasMarks(event)" :event="event" :zone="zone" :size="16" />
          <!-- El estado de sincronización: «sin sincronizar» o «en conflicto».
               Un evento al día no dibuja nada. -->
          <SyncBadge :event="event" />
          <!-- Marcar hecho el bloque: el mismo control que la grilla, acá en la
               fila. Sin ETag no se puede guardar, queda deshabilitado. -->
          <button
            v-if="hasGoalToggle(event)"
            type="button"
            class="flex h-6 w-6 shrink-0 items-center justify-center text-tx-main transition-colors duration-150 ease-in-out focus-visible:outline-2 focus-visible:outline-ui-focus enabled:hover:bg-ui-hover disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="!event.etag"
            :aria-pressed="!!event.goal_done"
            :aria-label="event.goal_done ? t('objetivo.deshacer') : t('objetivo.marcarHecho')"
            :title="event.goal_done ? t('objetivo.deshacer') : t('objetivo.marcarHecho')"
            data-testid="goal-done"
            @click.stop="emit('goalDone', event, !event.goal_done)">
            <span
              class="flex h-4 w-4 items-center justify-center rounded-corner-full border"
              :class="event.goal_done ? 'border-primary bg-primary/30' : 'border-ui-line'">
              <ThemeIcon v-if="event.goal_done" name="object-select" type="symbol" :size="12" alt="" />
            </span>
          </button>
        </div>
      </template>
    </ListRow>
  </ListGroup>
</template>
