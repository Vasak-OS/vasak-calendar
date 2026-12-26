<script lang="ts" setup>
/**
 * El formulario de crear, editar y borrar un evento.
 *
 * Es un diálogo flotante dentro de la ventana —superficie opaca `ui-float`, que
 * pone `DialogContent`—, con el estilo de Once UI que traen los componentes de
 * `vue-libvasak`: no dibuja controles propios. La lógica de armar el parche y de
 * validar vive en `tools/event-form.ts`, probada aparte; acá queda sólo juntar
 * lo que escribe la persona y mostrar lo que falta.
 *
 * ── Editar exige el ETag; un conflicto se resuelve antes de editar ────────────
 *
 * Editar un evento exige su ETag como `if_match` (decisión 3: edición
 * conservadora con precondición). El almacén lo entrega por fila, así que editar
 * se enciende cuando el evento lo tiene. Un evento recién creado sin confirmar
 * todavía no lo tiene: sigue en pausa —se puede ver y borrar, no editar— y se
 * muestra como **pendiente**. Un evento **en conflicto** no se edita: primero se
 * resuelve con «mantener la mía / tomar la del servidor», que esta ventana ofrece
 * con un aviso no destructivo (el botón abre la vista comparativa).
 */
import { open as openExternally } from '@tauri-apps/plugin-shell';
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import {
	ActionButton,
	AlertMessage,
	Badge,
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	FormGroup,
	ListGroup,
	ListRow,
	SelectField,
	StatusDot,
	SwitchRow,
	TextArea,
	TextInput,
} from '@vasakgroup/vue-libvasak';
import { computed, reactive, ref, watch } from 'vue';
import {
	type Calendario,
	type EventDetail,
	getEvent,
	type Person,
} from '@/composables/use-calendario';
import { buildCreate, buildEdit, type EventFormState, type Partstat } from '@/tools/event-form';
import { isoToDatePicker, isoToDateTimePicker } from '@/tools/ical-date';
import { type ImportedEvent, importToFormState } from '@/tools/ics-import';
import { type CalendarEvent, canEditEvent, isConflict } from '@/tools/mes';

const props = withDefaults(
	defineProps<{
		open: boolean;
		mode: 'create' | 'edit';
		/** Los calendarios donde se puede escribir. */
		calendars: Calendario[];
		/** La zona de la agenda, con la que se arman las fechas. */
		zone: string;
		/** El evento que se está editando o borrando, en modo `edit`. */
		event?: CalendarEvent | null;
		/** Un evento de un `.ics` abierto por argumento, para prellenar el alta. */
		importEvent?: ImportedEvent | null;
		/** El día que la vista tiene como foco (`AAAA-MM-DD`), para crear ahí. */
		defaultDay?: string;
		/** El mensaje de un fallo al escribir, ya traducido, que decide el padre. */
		error?: string;
		/** Mientras la escritura está en curso: desactiva los botones. */
		busy?: boolean;
		/** Contesta la invitación; devuelve el mensaje del fallo o `null`. Sin él no hay botones. */
		respond?: (event: CalendarEvent, partstat: Partstat) => Promise<string | null>;
	}>(),
	{ event: null, importEvent: null, defaultDay: '', error: '', busy: false, respond: undefined }
);

const emit = defineEmits<{
	'update:open': [open: boolean];
	/**
	 * Crear o editar: el parche armado, a dónde mandarlo y el `ifMatch` (vacío al
	 * crear; el ETag del evento al editar, para la precondición).
	 */
	submit: [
		value: {
			accountId: string;
			calendarId: string;
			payload: Record<string, unknown>;
			ifMatch: string;
		},
	];
	/** Borrar el evento que se está viendo. */
	'delete-event': [event: CalendarEvent];
	/** Abrir la vista comparativa para resolver el conflicto del evento. */
	'resolve-conflict': [event: CalendarEvent];
}>();

const { t } = useI18n();

/** Lo que junta el formulario. Reactivo para que los campos lo escriban. */
const form = reactive<EventFormState>({
	summary: '',
	calendar: '',
	allDay: false,
	start: '',
	end: '',
	startInstant: null,
	endInstant: null,
	location: '',
	description: '',
	categories: '',
});

/** Lo que falta, como clave de i18n. Se limpia al tocar cualquier cosa. */
const localError = ref('');

/** Invitaciones del evento abierto: se piden aparte y sólo se muestran. */
const detail = ref<EventDetail | null>(null);
const detailState = ref<'idle' | 'loading' | 'error'>('idle');

/** Si está pidiendo confirmación para borrar. */
const confirmingDelete = ref(false);

/** Las opciones del desplegable de calendarios: su nombre, su id global. */
const calendarOptions = computed(() =>
	props.calendars.map((c) => ({ label: c.nombre, value: c.url }))
);

/** Si el evento que se está viendo está en conflicto con el servidor. */
const eventInConflict = computed(
	() => props.mode === 'edit' && !!props.event && isConflict(props.event)
);

/**
 * Se puede guardar al crear siempre; al editar, sólo si el evento tiene ETag y
 * no está en conflicto. Un conflicto se resuelve antes de editar: se muestra el
 * aviso con el botón que abre la comparación, no «Guardar» apagado sin más.
 */
const canSave = computed(
	() => props.mode === 'create' || (canEditEvent(props.event) && !eventInConflict.value)
);

/**
 * Por qué no se puede editar todavía, como clave de i18n, o vacío si sí se
 * puede. Un evento sin ETag está pendiente de sincronizar; uno en conflicto se
 * resuelve primero.
 */
const pendingNote = computed(() => {
	if (props.mode !== 'edit' || canSave.value || eventInConflict.value) {
		return '';
	}
	return 'editor.pendiente';
});

/** El título del diálogo según para qué se abrió. */
const title = computed(() =>
	props.mode === 'create' ? t('editor.tituloCrear') : t('editor.tituloEditar')
);

// Al abrirse, arranca el formulario: en blanco para crear (en el día del foco),
// o con lo que trae el evento para ver/editar.
watch(
	() => [props.open, props.event, props.mode, props.importEvent] as const,
	([open]) => {
		if (!open) {
			return;
		}
		localError.value = '';
		confirmingDelete.value = false;
		detail.value = null;
		detailState.value = 'idle';
		if (props.mode === 'edit' && props.event) {
			fillFrom(props.event);
			void loadDetail(props.event.uid);
		} else if (props.mode === 'create' && props.importEvent) {
			fillFromImport(props.importEvent);
		} else {
			fillBlank();
		}
	},
	{ immediate: true }
);

/**
 * Prellena con lo que trae el `.ics`, dejando el calendario en el primero
 * escribible para que la persona elija; no guarda nada hasta confirmar.
 */
function fillFromImport(ev: ImportedEvent) {
	Object.assign(form, importToFormState(ev, props.zone, props.calendars[0]?.url ?? ''));
}

/** Arranca el formulario vacío, con un hueco de una hora en el día del foco. */
function fillBlank() {
	const day = props.defaultDay || today();
	form.summary = '';
	form.calendar = props.calendars[0]?.url ?? '';
	form.allDay = false;
	form.start = `${day}T09:00`;
	form.end = `${day}T10:00`;
	// Un alta en blanco no arranca de ningún instante: no hay ocurrencia que conservar.
	form.startInstant = null;
	form.endInstant = null;
	form.location = '';
	form.description = '';
	form.categories = '';
}

/**
 * Carga lo que se sabe del evento. El título, las fechas, todo-el-día y las
 * categorías salen de la vez que se está mirando (las categorías sí viajan con la
 * ocurrencia); la ubicación y la descripción no viajan con la ocurrencia (harían
 * falta de `GetEvent`), así que quedan en blanco. Por eso la edición es
 * conservadora: un campo en blanco no se manda, y el que la persona no tocó no se
 * pisa (ver `buildEdit`/`store::put_event`).
 */
function fillFrom(event: CalendarEvent) {
	form.summary = event.title;
	form.calendar = event.calendar;
	form.allDay = event.all_day;
	if (event.all_day) {
		form.start = isoToDatePicker(event.start, true, props.zone);
		form.end = isoToDatePicker(event.end, true, props.zone);
		form.startInstant = null;
		form.endInstant = null;
	} else {
		form.start = isoToDateTimePicker(event.start, props.zone);
		form.end = isoToDateTimePicker(event.end, props.zone);
		// El instante de origen viaja para no perder la ocurrencia en la hora
		// repetida de la vuelta del horario de verano (ver `pickerToIcalWithOrigin`).
		// Sólo en un evento de una sola vez: en una instancia de una serie, emitir el
		// instante exacto en UTC reanclaría la regla —el almacén reemplaza el DTSTART
		// del maestro y la serie entera se correría de hora—, así que una serie sigue
		// por el reloj de pared de siempre.
		const single = !event.recurring;
		form.startInstant = single ? event.start : null;
		form.endInstant = single ? event.end || null : null;
	}
	form.location = '';
	form.description = '';
	form.categories = (event.categories ?? []).join(', ');
}

/** Invitaciones del evento abierto: se piden aparte y sólo se muestran. */

const STATUS: Record<string, { key: string; tone: 'success' | 'error' | 'warning' | 'neutral' }> = {
	accepted: { key: 'invitaciones.aceptado', tone: 'success' },
	declined: { key: 'invitaciones.rechazado', tone: 'error' },
	'needs-action': { key: 'invitaciones.pendiente', tone: 'neutral' },
	tentative: { key: 'invitaciones.tentativo', tone: 'warning' },
};

/** El estado del PARTSTAT como texto traducido y tono; vacío o desconocido es «—». */
function statusOf(p: Person) {
	const s = STATUS[p.status.toLowerCase()];
	return { label: s ? t(s.key) : t('invitaciones.sinEstado'), tone: s?.tone ?? 'neutral' };
}

const ROLE: Record<string, { key: string; tone: 'accent' | 'neutral' }> = {
	'req-participant': { key: 'invitaciones.rolRequerido', tone: 'neutral' },
	'opt-participant': { key: 'invitaciones.rolOpcional', tone: 'neutral' },
	chair: { key: 'invitaciones.rolModerador', tone: 'accent' },
	'non-participant': { key: 'invitaciones.rolInformado', tone: 'neutral' },
};

/** El ROLE como texto traducido y tono, o `null` si el motor no lo manda o no se reconoce. */
function roleOf(p: Person) {
	const r = ROLE[(p.role ?? '').toLowerCase()];
	return r ? { label: t(r.key), tone: r.tone } : null;
}

const RSVP: { value: Partstat; key: string }[] = [
	{ value: 'accepted', key: 'invitaciones.aceptar' },
	{ value: 'declined', key: 'invitaciones.rechazar' },
	{ value: 'tentative', key: 'invitaciones.tentativoAccion' },
];
const rsvpBusy = ref(false);
const rsvpError = ref('');

/** Se puede contestar si soy invitado y el evento ya tiene ETag (no está en pausa). */
const canRespond = computed(
	() =>
		!!props.respond &&
		!!detail.value?.amIAttendee &&
		canEditEvent(props.event) &&
		!eventInConflict.value
);

/** Manda mi respuesta y relee el detalle para reflejar el estado confirmado. */
async function onRespond(partstat: Partstat) {
	const event = props.event;
	if (!event || !props.respond || rsvpBusy.value) return;
	rsvpBusy.value = true;
	rsvpError.value = '';
	try {
		const fallo = await props.respond(event, partstat);
		if (fallo) {
			rsvpError.value = fallo;
			return;
		}
		detail.value = await getEvent(event.uid, '');
	} catch {
		rsvpError.value = t('invitaciones.noSePudo');
	} finally {
		rsvpBusy.value = false;
	}
}

/** Hay algo que mostrar sólo si hay organizador o al menos un asistente. */
const hasInvites = computed(
	() => !!detail.value && (!!detail.value.organizer || detail.value.attendees.length > 0)
);

/** El enlace de la videollamada del evento, ya reconocido y validado por el
 * programa (sólo `http`/`https`). Vacío si el evento no trae ninguno. */
const meetingUrl = computed(() => detail.value?.meetingUrl ?? '');
const joinError = ref('');

/** Abre el enlace con el navegador. No abre nada solo: lo puso quien creó el
 * evento, y se abre sólo cuando la persona toca «Unirse». */
async function onJoin() {
	if (!meetingUrl.value) return;
	joinError.value = '';
	try {
		await openExternally(meetingUrl.value);
	} catch {
		joinError.value = t('videollamada.noSePudoAbrir');
	}
}

/** Pide el detalle del evento existente; un fallo deja el diálogo sin la sección. */
async function loadDetail(uid: string) {
	detail.value = null;
	detailState.value = 'loading';
	try {
		const d = await getEvent(uid, '');
		// Si mientras tanto se abrió otro evento, esta respuesta ya no vale.
		if (props.event?.uid !== uid) {
			return;
		}
		detail.value = d;
		detailState.value = 'idle';
	} catch {
		if (props.event?.uid === uid) {
			detailState.value = 'error';
		}
	}
}

/** Hoy, `AAAA-MM-DD`, para abrir el formulario cuando no hay día de foco. */
function today(): string {
	return isoToDatePicker(new Date().toISOString(), false, props.zone);
}

/**
 * Cambiar entre todo-el-día y con hora: recorta o completa el valor del campo
 * para que no quede a medio formato cuando cambia el tipo de `<input>`.
 */
watch(
	() => form.allDay,
	(allDay, antes) => {
		if (allDay === antes) {
			return;
		}
		form.start = convertValue(form.start, allDay);
		form.end = convertValue(form.end, allDay);
	}
);

/** `AAAA-MM-DDTHH:MM` ⇄ `AAAA-MM-DD` según si pasa a todo-el-día. */
function convertValue(value: string, toAllDay: boolean): string {
	const day = value.slice(0, 10);
	if (toAllDay) {
		return day;
	}
	return value.includes('T') ? value : `${day}T09:00`;
}

function close() {
	emit('update:open', false);
}

/**
 * Valida y, si está bien, emite el parche. Al crear arma el parche sin `id` y
 * manda `ifMatch` vacío; al editar lo arma con el `id` del evento y manda su
 * ETag como `ifMatch`, para la precondición.
 */
function onSave() {
	localError.value = '';
	const result =
		props.mode === 'edit' && props.event
			? buildEdit(form, props.zone, props.event.uid)
			: buildCreate(form, props.zone);
	if (!result.ok) {
		localError.value = t(result.error);
		return;
	}
	emit('submit', {
		accountId: result.accountId,
		calendarId: result.calendarId,
		payload: result.patch,
		ifMatch: props.mode === 'edit' ? (props.event?.etag ?? '') : '',
	});
}

function onDelete() {
	if (props.event) {
		emit('delete-event', props.event);
	}
}

/** Abre la vista comparativa para resolver el conflicto del evento. */
function onResolve() {
	if (props.event) {
		emit('resolve-conflict', props.event);
	}
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent size="lg">
      <DialogHeader closable>
        <DialogTitle>{{ title }}</DialogTitle>
      </DialogHeader>

      <DialogBody>
        <div class="flex flex-col gap-4">
          <!-- En conflicto: un aviso no destructivo que no toca el evento, con el
               botón que abre la comparación «la mía / la del servidor». Se resuelve
               antes de poder editar. -->
          <AlertMessage
            v-if="eventInConflict"
            tone="warning"
            icon="auto"
            :title="t('conflicto.tituloEvento')">
            {{ t('conflicto.descripcionEvento') }}
            <template #actions>
              <ActionButton
                variant="secondary"
                size="sm"
                :label="t('conflicto.resolver')"
                :disabled="busy"
                @click="onResolve" />
            </template>
          </AlertMessage>

          <FormGroup :label="t('editor.titulo')" v-slot="{ id }">
            <TextInput
              :id="id"
              v-model="form.summary"
              :placeholder="t('editor.tituloPlaceholder')"
              :disabled="busy" />
          </FormGroup>

          <FormGroup :label="t('editor.calendario')" v-slot="{ id }">
            <SelectField
              :id="id"
              v-model="form.calendar"
              :options="calendarOptions"
              :disabled="busy || mode === 'edit'" />
          </FormGroup>

          <SwitchRow
            v-model="form.allDay"
            :label="t('editor.todoElDia')"
            :disabled="busy" />

          <!-- Comienzo y fin, uno al lado del otro cuando el diálogo da el ancho
               y apilados cuando no: el envoltorio es un contenedor. -->
          <div class="@container">
            <div class="grid grid-cols-1 gap-4 @sm:grid-cols-2">
              <FormGroup :label="t('editor.comienzo')" v-slot="{ id }">
                <TextInput
                  :id="id"
                  v-model="form.start"
                  :type="form.allDay ? 'date' : 'datetime-local'"
                  :disabled="busy" />
              </FormGroup>
              <FormGroup :label="t('editor.fin')" v-slot="{ id }">
                <TextInput
                  :id="id"
                  v-model="form.end"
                  :type="form.allDay ? 'date' : 'datetime-local'"
                  :disabled="busy" />
              </FormGroup>
            </div>
          </div>

          <FormGroup :label="t('editor.ubicacion')" v-slot="{ id }">
            <TextInput
              :id="id"
              v-model="form.location"
              :placeholder="t('editor.ubicacionPlaceholder')"
              :disabled="busy" />
          </FormGroup>

          <FormGroup :label="t('editor.descripcion')" v-slot="{ id }">
            <TextArea :id="id" v-model="form.description" :rows="3" :disabled="busy" />
          </FormGroup>

          <FormGroup :label="t('editor.categorias')" v-slot="{ id }">
            <TextInput
              :id="id"
              v-model="form.categories"
              :placeholder="t('editor.categoriasPlaceholder')"
              :disabled="busy" />
          </FormGroup>

          <!-- Unirse a la videollamada del evento. El enlace ya lo reconoció y
               validó el programa (sólo http/https); se abre con el navegador al
               tocar, nunca solo, porque lo puso quien creó el evento. -->
          <ActionButton
            v-if="meetingUrl"
            variant="primary"
            :label="t('videollamada.unirse')"
            @click="onJoin" />
          <p v-if="joinError" class="text-body-s text-tx-muted" role="status">{{ joinError }}</p>

          <!-- Quién organiza y quiénes van: sólo lectura. Nombre y correo son texto
               del servidor, sin verificar (el organizador es un campo libre). -->
          <p v-if="detailState === 'loading'" class="text-body-s text-tx-muted" role="status">
            {{ t('invitaciones.cargando') }}
          </p>
          <p v-else-if="detailState === 'error'" class="text-body-s text-tx-muted" role="status">
            {{ t('invitaciones.noSePudo') }}
          </p>
          <section v-else-if="hasInvites && detail" class="flex min-w-0 flex-col gap-2">
            <h3 class="text-body-s font-semibold text-tx-muted">{{ t('invitaciones.titulo') }}</h3>
            <p v-if="detail.organizer" class="min-w-0 truncate text-body-s">
              {{ t('invitaciones.organiza').replace('{0}', detail.organizer.name || detail.organizer.email) }}
            </p>
            <ListGroup v-if="detail.attendees.length" divided role="group" :label="t('invitaciones.titulo')">
              <ListRow
                v-for="(a, i) in detail.attendees"
                :key="`${a.email}-${i}`"
                truncate
                :title="a.name || a.email"
                :description="a.name ? a.email : ''"
                :meta="statusOf(a).label">
                <template #leading>
                  <StatusDot :tone="statusOf(a).tone" />
                </template>
                <template v-if="roleOf(a) || a.rsvp" #trailing>
                  <div class="flex shrink-0 items-center gap-1.5">
                    <Badge v-if="roleOf(a)" size="sm" :tone="roleOf(a)!.tone" :label="roleOf(a)!.label" />
                    <Badge
                      v-if="a.rsvp"
                      size="sm"
                      tone="info"
                      :label="t('invitaciones.esperaRespuesta')"
                      :title="t('invitaciones.esperaRespuesta')" />
                  </div>
                </template>
              </ListRow>
            </ListGroup>
            <div v-if="canRespond && detail" class="flex min-w-0 flex-wrap items-center gap-2" role="group" :aria-label="t('invitaciones.tuRespuesta')">
              <span class="text-body-s text-tx-muted">{{ t('invitaciones.tuRespuesta') }}</span>
              <ActionButton
                v-for="r in RSVP"
                :key="r.value"
                variant="secondary"
                :pressed="detail.myResponse === r.value"
                :label="t(r.key)"
                :disabled="rsvpBusy"
                @click="onRespond(r.value)" />
            </div>
            <p v-if="rsvpError" class="text-body-s text-tx-muted" role="status">{{ rsvpError }}</p>
          </section>

          <!-- Lo que falta (validación) o lo que falló al escribir (del padre),
               anunciado para el lector de pantalla. -->
          <p
            v-if="localError || error"
            class="text-body-s text-tx-muted"
            role="status">
            {{ localError || error }}
          </p>

          <!-- Un evento sin ETag está pendiente de sincronizar y no se puede
               editar todavía: se dice, para que «Guardar» apagado no parezca un
               error. Un conflicto tiene su propio aviso arriba. -->
          <p v-if="pendingNote" class="text-body-s text-tx-muted" role="note">
            {{ t(pendingNote) }}
          </p>
        </div>
      </DialogBody>

      <DialogFooter>
        <!-- Borrar, con una confirmación en el mismo pie: un clic lo pide, el
             segundo lo hace. -->
        <template v-if="mode === 'edit'">
          <template v-if="confirmingDelete">
            <ActionButton
              variant="secondary"
              :label="t('editor.cancelar')"
              :disabled="busy"
              @click="confirmingDelete = false" />
            <ActionButton
              variant="danger"
              :label="t('editor.borrarConfirmar')"
              :loading="busy"
              @click="onDelete" />
          </template>
          <template v-else>
            <ActionButton
              variant="danger"
              icon="user-trash"
              :label="t('editor.borrar')"
              :disabled="busy"
              @click="confirmingDelete = true" />
            <ActionButton
              variant="primary"
              :label="t('editor.guardar')"
              :disabled="busy || !canSave"
              @click="onSave" />
          </template>
        </template>
        <template v-else>
          <ActionButton
            variant="secondary"
            :label="t('editor.cancelar')"
            :disabled="busy"
            @click="close" />
          <ActionButton
            variant="primary"
            :label="t('editor.guardar')"
            :loading="busy"
            @click="onSave" />
        </template>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
