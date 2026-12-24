<script lang="ts" setup>
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import {
	ActionButton,
	Badge,
	EmptyState,
	RevealTransition,
	SegmentedControl,
	type SegmentedOption,
	SlideTransition,
	ThemeIcon,
	type TransitionSide,
} from '@vasakgroup/vue-libvasak';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import AccountsPanel from '@/components/calendar/AccountsPanel.vue';
import ColumnsView from '@/components/calendar/ColumnsView.vue';
import ConflictDialog from '@/components/calendar/ConflictDialog.vue';
import EventDialog from '@/components/calendar/EventDialog.vue';
import GoalDialog from '@/components/calendar/GoalDialog.vue';
import MonthAgenda from '@/components/calendar/MonthAgenda.vue';
import MonthGrid from '@/components/calendar/MonthGrid.vue';
import MonthNavigation from '@/components/calendar/MonthNavigation.vue';
import TasksView from '@/components/calendar/TasksView.vue';
import TimeGridView from '@/components/calendar/TimeGridView.vue';
import ViewSwitcher from '@/components/calendar/ViewSwitcher.vue';
import YearView from '@/components/calendar/YearView.vue';
import { getEvent, useCalendario } from '@/composables/use-calendario';
import { type Task, useTasks } from '@/composables/use-tasks';
import WindowAppLayout from '@/layouts/WindowAppLayout.vue';
import { type AppMode, isAppMode, savedMode, saveMode } from '@/tools/app-mode';
import { buildRsvp, type Partstat } from '@/tools/event-form';
import {
	type GoalSpec,
	goalBlocksInWeek,
	goalProgress,
	goalTemplateOf,
	missedBlocks,
	parseGoalSpec,
	type Relocation,
	relocationPlan,
	weekKeys,
	weekStartOf,
} from '@/tools/goals';
import { destinoDeImport, type ImportedEvent } from '@/tools/ics-import';
import type { CalendarEvent } from '@/tools/mes';
import { NARROW_ONLY, type Pane, paneClass, WIDE_ONLY } from '@/tools/narrow-layout';
import { buildTaskDueChange } from '@/tools/task-grid';
import { buildTimeChange } from '@/tools/time-grid';
import { periodTitle } from '@/tools/views';
import { civilDe, claveCivil } from '@/tools/zona';

const { t, locale } = useI18n();
const {
	view,
	anchor,
	setView,
	show,
	zona,
	zonaElegida,
	zonaDelSistema,
	zonaAjena,
	elegirZona,
	dias,
	cuentas,
	calendarios,
	hiddenCalendars,
	toggleCalendarVisibility,
	categories,
	hiddenCategories,
	toggleCategoryVisibility,
	cargando,
	avisos,
	sinPermiso,
	eventos,
	eventsOf,
	cargar,
	refresh,
	focusDay,
	writeEvent,
	markGoalBlockDone,
	relocateGoalBlocks,
	relocando,
	createGoal,
	setCalendarColor,
	deleteEvent,
	getConflict,
	resolveConflict,
	pedirPermisoDeNuevo,
	syncStatuses,
	refreshFailures,
	goPrevious,
	goNext,
	goToToday,
} = useCalendario();

/**
 * Las tareas, para dibujar en la grilla las que vencen y para reservarles o
 * moverles el rato arrastrándolas. Es una instancia propia del calendario,
 * aparte de la de `TasksView` (su lista): las dos leen del mismo almacén y el
 * aviso de cambios las mantiene al día, así que un rato reservado desde la grilla
 * aparece también en la lista. Sólo se usa lo que la grilla necesita: la lista y
 * la escritura; el resto (crear, completar, borrar, conflictos) vive en la vista
 * de tareas.
 */
const {
	tasks: tareas,
	notices: avisosTareas,
	cargar: cargarTareas,
	writeTask: writeTarea,
} = useTasks();

/**
 * Los avisos que ve la persona: los del calendario y los de las tareas juntos.
 * Sin esto, un fallo al leer las tareas (el servicio caído, un impostor) se queda
 * en los avisos de su propia instancia y la grilla se ve vacía sin decir por qué.
 */
const avisosMostrados = computed(() => [...avisos.value, ...avisosTareas.value]);

/**
 * «Actualizar» relee también las tareas: si la primera lectura falló y el
 * servicio se recuperó sin que el almacén avisara de un cambio, apretar el botón
 * las trae, igual que a los eventos.
 */
function onRefresh() {
	void refresh();
	void cargarTareas();
}

/**
 * Una tarea a la que se le reservó o movió el rato en la grilla: se guarda por el
 * mismo camino que editar una tarea (`put_task` con el ETag como `ifMatch`) con
 * un parche que lleva sólo `{ id, due }`. El 412 lo maneja el almacén. Como el
 * arrastre de un evento, al soltar no hay diálogo: un fallo va a los avisos.
 */
async function onTaskChange(value: { task: Task; picker: string }) {
	const built = buildTaskDueChange(value.task, zona.value, value.picker);
	if (!built || !value.task.etag) return;
	const fallo = await writeTarea(built.accountId, built.calendarId, built.payload, value.task.etag);
	if (fallo) avisos.value = [...avisos.value, fallo];
}

/**
 * En qué parte se está: el calendario o las tareas. Es una preferencia de la
 * ventana y se recuerda (`tools/app-mode.ts`). Las tareas son la última pieza de
 * M3: viven en el mismo almacén y la misma área que los eventos, así que la
 * ventana es la misma y sólo cambia qué se mira.
 */
const mode = ref<AppMode>(savedMode());

/** Las dos partes, para el selector de arriba. */
const modeOptions = computed<SegmentedOption<AppMode>[]>(() => [
	{ value: 'calendar', label: t('modo.calendario') },
	{ value: 'tasks', label: t('modo.tareas') },
]);

/** Cambia de parte y recuerda la elección. */
function setMode(next: AppMode) {
	mode.value = isAppMode(next) ? next : 'calendar';
	saveMode(mode.value);
}

/**
 * El formulario de crear / editar / borrar un evento.
 *
 * Crear necesita algún calendario donde escribir; sin ninguno, el botón de
 * agregar no aparece. `dialogError` lleva al diálogo el mensaje de un fallo de
 * escritura ya resuelto, y `dialogBusy` desactiva sus botones mientras guarda.
 */
const dialogOpen = ref(false);
const dialogMode = ref<'create' | 'edit'>('create');
const dialogEvent = ref<CalendarEvent | null>(null);
const dialogError = ref('');
const dialogBusy = ref(false);

/** Tiene que coincidir con el evento que emite el backend al abrir un `.ics`. */
const EVENTO_ABRIR_ICS = 'abrir-ics';
/** El `.ics` que está prellenando el alta ahora. */
const importEvent = ref<ImportedEvent | null>(null);
/**
 * Los `.ics` que llegaron con un diálogo ya abierto, esperando turno. No se
 * pisa lo que la persona tiene abierto —un evento a medio editar, u otro import—:
 * se encolan y se abren de a uno cuando el diálogo se cierra.
 */
const importQueue = ref<ImportedEvent[]>([]);
let desuscribirIcs: (() => void) | null = null;

// Al cerrar el diálogo se descarta el `.ics` abierto y se atiende el siguiente de
// la cola, si hay. El próximo alta manual arranca en blanco.
watch(dialogOpen, (abierto) => {
	if (abierto) return;
	importEvent.value = null;
	const siguiente = importQueue.value.shift();
	if (siguiente) void nextTick().then(() => abrirImport(siguiente));
});

/** Recibe un `.ics` para abrir: lo abre si no hay nada, o lo encola si el diálogo está abierto. */
function recibirImport(ev: ImportedEvent) {
	if (destinoDeImport(dialogOpen.value) === 'encolar') {
		importQueue.value.push(ev);
	} else {
		abrirImport(ev);
	}
}

/** Abre el alta prellenada con un `.ics`. */
function abrirImport(ev: ImportedEvent) {
	importEvent.value = ev;
	dialogMode.value = 'create';
	dialogEvent.value = null;
	dialogError.value = '';
	dialogOpen.value = true;
}

/** Si hay algún calendario donde se pueda crear un evento. */
const canCreate = computed(() => calendarios.value.length > 0);

/** Abre el formulario en blanco para crear un evento en el día del foco. */
function openCreate() {
	importEvent.value = null;
	dialogMode.value = 'create';
	dialogEvent.value = null;
	dialogError.value = '';
	dialogOpen.value = true;
}

/** Abre un evento para verlo o borrarlo. */
function openEvent(event: CalendarEvent) {
	dialogMode.value = 'edit';
	dialogEvent.value = event;
	dialogError.value = '';
	dialogOpen.value = true;
}

/** Crea o edita el evento con lo que armó el formulario; cierra si salió bien. */
async function onSubmit(value: {
	accountId: string;
	calendarId: string;
	payload: Record<string, unknown>;
	ifMatch: string;
}) {
	dialogBusy.value = true;
	dialogError.value = '';
	try {
		const fallo = await writeEvent(value.accountId, value.calendarId, value.payload, value.ifMatch);
		if (fallo) {
			dialogError.value = fallo;
			return;
		}
		dialogOpen.value = false;
	} finally {
		dialogBusy.value = false;
	}
}

/**
 * Los objetivos (`vasak-calendar#10`, Fase 1). `goalDialogOpen` abre el
 * formulario; `goalSpecs` cachea la especificación de cada objetivo, que vive en
 * el evento plantilla y se lee con `getEvent` una sola vez por objetivo.
 */
const goalDialogOpen = ref(false);
const goalBusy = ref(false);
const goalError = ref('');
const goalSpecs = ref(new Map<string, GoalSpec | null>());

/** Abre el formulario de crear un objetivo. */
function openGoal() {
	goalError.value = '';
	goalDialogOpen.value = true;
}

/** Crea el objetivo con lo que armó el formulario; cierra si salió bien. */
async function onGoalSubmit(value: { spec: GoalSpec; name: string; calendar: string }) {
	goalBusy.value = true;
	goalError.value = '';
	try {
		const fallo = await createGoal(value.spec, value.name, value.calendar);
		if (fallo) {
			goalError.value = fallo.startsWith('editor.') ? t(fallo) : fallo;
			return;
		}
		goalDialogOpen.value = false;
	} finally {
		goalBusy.value = false;
	}
}

/** Los ids de objetivo presentes en los eventos del mes, sin repetir. */
const goalIds = computed(() => {
	const ids = new Set<string>();
	for (const e of eventos.value) {
		if (e.goal) ids.add(e.goal);
	}
	return [...ids];
});

// Para cada objetivo nuevo, leer su especificación del evento plantilla una vez.
// La plantilla es el evento de todo-el-día con ese `goal`; su `goalSpec` trae el
// JSON. Sólo se cachea una lectura exitosa: si la plantilla todavía no está a la
// vista o la lectura falla, no se guarda nada y se reintenta al recargar (#96);
// un `null` cacheado es «la spec no se entendió», que sí es definitivo.
watch(
	goalIds,
	async (ids) => {
		for (const id of ids) {
			if (goalSpecs.value.has(id)) continue;
			const template = goalTemplateOf(eventos.value, id);
			if (!template) continue;
			try {
				const detail = await getEvent(template.uid);
				goalSpecs.value.set(id, parseGoalSpec(detail.goalSpec));
				goalSpecs.value = new Map(goalSpecs.value);
			} catch {
				// Lectura fallida: no se cachea, se reintenta en la próxima carga.
			}
		}
	},
	{ immediate: true }
);

/** Cada objetivo con su nombre y su progreso de la semana («2 de 3»). */
const goalsView = computed(() => {
	const weekStart = weekStartOf(claveCivil(civilDe(new Date(), zona.value)));
	// La tira cuenta la **semana en curso**. Sólo tiene sentido si esa semana
	// entera está a la vista: si la grilla no cubre los siete días, sus bloques no
	// están cargados y el conteo mentiría (#96). Entonces no se muestra.
	const aLaVista = new Set(dias.value.map((d) => d.clave));
	for (const clave of weekKeys(weekStart)) {
		if (!aLaVista.has(clave)) return [];
	}
	const out: { id: string; name: string; done: number; total: number }[] = [];
	for (const id of goalIds.value) {
		const spec = goalSpecs.value.get(id);
		if (!spec) continue;
		const template = goalTemplateOf(eventos.value, id);
		const blocks = goalBlocksInWeek(eventos.value, id, weekStart, zona.value);
		const { done, total } = goalProgress(blocks, spec.perPeriod);
		out.push({ id, name: template?.title ?? '', done, total });
	}
	return out;
});

/** La semana en curso y el instante de pared de ahora, en la zona de la agenda. */
function weekNow() {
	const ahora = civilDe(new Date(), zona.value);
	const hoyCivil = claveCivil(ahora);
	const hh = String(ahora.hora).padStart(2, '0');
	const mm = String(ahora.minuto).padStart(2, '0');
	return { weekStart: weekStartOf(hoyCivil), nowWall: `${hoyCivil}T${hh}:${mm}` };
}

/**
 * Reubicación automática de los bloques perdidos (`#10`, Fase 3). Corre **después
 * de cargar** (no en cada render) y sólo con la semana entera a la vista, porque si
 * no sus bloques no están cargados. Guardas contra el bucle de escritura: el
 * composable levanta `relocando` mientras escribe y relee (una sola vez), y
 * `intentados` recuerda cada bloque ya probado, así que un fallo no se reintenta
 * en cada relectura. Un bloque movido cae en el futuro y deja de ser perdido.
 */
const intentados = new Set<string>();
async function relocateMissed() {
	if (relocando.value || cargando.value) return;
	const { weekStart, nowWall } = weekNow();
	const aLaVista = new Set(dias.value.map((d) => d.clave));
	if (weekKeys(weekStart).some((clave) => !aLaVista.has(clave))) return;
	const nowIso = new Date().toISOString();
	const moves: Relocation[] = [];
	for (const id of goalIds.value) {
		const spec = goalSpecs.value.get(id);
		if (!spec) continue;
		const blocks = goalBlocksInWeek(eventos.value, id, weekStart, zona.value);
		const missed = missedBlocks(blocks, nowIso).filter(
			(b) => b.etag && !intentados.has(`${b.uid}|${b.start}`)
		);
		for (const m of relocationPlan(spec, missed, eventos.value, weekStart, zona.value, nowWall)) {
			intentados.add(`${m.event.uid}|${m.event.start}`);
			moves.push(m);
		}
	}
	const fallo = await relocateGoalBlocks(moves);
	if (fallo) avisos.value = [...avisos.value, fallo];
}
watch([eventos, goalSpecs, cargando], relocateMissed);

/** Marca o desmarca hecho un bloque de objetivo; un fallo va a los avisos. */
async function onGoalDone(event: CalendarEvent, done: boolean) {
	const fallo = await markGoalBlockDone(event, done);
	if (fallo) avisos.value = [...avisos.value, fallo.startsWith('editor.') ? t(fallo) : fallo];
}

/** Contesta una invitación por el mismo camino que editar; devuelve el fallo o `null`. */
async function onRespond(event: CalendarEvent, partstat: Partstat): Promise<string | null> {
	const built = buildRsvp(event, partstat);
	if (!built || !event.etag) return t('editor.noSePuede');
	return writeEvent(built.accountId, built.calendarId, built.patch, event.etag);
}

/**
 * Un evento movido o estirado en la grilla: se comitea por el mismo camino que
 * el formulario (`writeEvent` con el ETag como `ifMatch`) con un parche que lleva
 * sólo `{ id, start, end }`. El 412 lo maneja el almacén (diálogo de conflicto).
 */
async function onTimeChange(value: { event: CalendarEvent; start: string; end: string | null }) {
	const built = buildTimeChange(value.event, zona.value, value);
	if (!built || !value.event.etag) return;
	const fallo = await writeEvent(built.accountId, built.calendarId, built.patch, value.event.etag);
	// Al soltar no hay diálogo donde mostrar el error como en `onSubmit`; el bloque
	// vuelve a su lugar solo, pero sin aviso el arrastre fallaría en silencio. Se
	// muestra en los mismos avisos que un fallo de lectura, hasta la próxima carga.
	if (fallo) avisos.value = [...avisos.value, fallo];
}

/**
 * Cambiar el color de un calendario desde el panel. Se encola; el color local
 * cambia en el acto. Un fallo —un color que el almacén rechaza, o sin permiso—
 * se muestra en los avisos, como el de un arrastre que no se pudo guardar.
 */
async function onSetColor(url: string, color: string) {
	const fallo = await setCalendarColor(url, color);
	if (fallo) {
		avisos.value = [...avisos.value, fallo === 'cuentas.noSePuede' ? t(fallo) : fallo];
	}
}

/**
 * El diálogo de resolver un conflicto, con la comparación «la mía / la del
 * servidor». Se abre desde el aviso del evento en conflicto.
 */
const conflictOpen = ref(false);
const conflictEvent = ref<CalendarEvent | null>(null);
const conflictError = ref('');
const conflictBusy = ref(false);

/** Deja el formulario del evento y abre la comparación del conflicto. */
function openConflict(event: CalendarEvent) {
	dialogOpen.value = false;
	conflictEvent.value = event;
	conflictError.value = '';
	conflictOpen.value = true;
}

/** Resuelve el conflicto con la elección de la persona; cierra si salió bien. */
async function onResolveConflict(choice: 'keep_local' | 'take_server') {
	if (!conflictEvent.value) {
		return;
	}
	conflictBusy.value = true;
	conflictError.value = '';
	try {
		const fallo = await resolveConflict(conflictEvent.value.uid, choice);
		if (fallo) {
			conflictError.value = fallo === 'editor.noSePuede' ? t(fallo) : fallo;
			return;
		}
		conflictOpen.value = false;
	} finally {
		conflictBusy.value = false;
	}
}

/** Borra el evento del formulario; cierra si salió bien. */
async function onDeleteEvent(event: CalendarEvent) {
	dialogBusy.value = true;
	dialogError.value = '';
	try {
		const fallo = await deleteEvent(event);
		if (fallo) {
			dialogError.value = fallo === 'editor.noSePuede' ? t(fallo) : fallo;
			return;
		}
		dialogOpen.value = false;
	} finally {
		dialogBusy.value = false;
	}
}

/**
 * El botón de «volver a pedir el permiso»: mientras pide se desactiva —no es
 * instantáneo y dos clics seguidos chocan con el techo de uno por minuto— y, si
 * no se pudo ni reabrir el diálogo, deja debajo el motivo traducido (el techo, o
 * un recurso ajeno). Si se reabrió, `pedirPermisoDeNuevo` ya releyó: o aparece
 * el calendario, o vuelve el mismo estado porque la persona dijo que no de nuevo.
 */
const pidiendoPermiso = ref(false);
const avisoPermiso = ref('');
async function reclamarPermiso() {
	if (pidiendoPermiso.value) {
		return;
	}
	avisoPermiso.value = '';
	pidiendoPermiso.value = true;
	try {
		const key = await pedirPermisoDeNuevo();
		avisoPermiso.value = key ? t(key) : '';
	} finally {
		pidiendoPermiso.value = false;
	}
}

/**
 * El título del período que se está mirando —el mes, el día, la semana, el
 * año—, en el idioma de la sesión y en la zona de la agenda (`tools/views.ts`).
 */
const title = computed(() =>
	periodTitle(view.value, anchor.value, dias.value, zona.value, locale.value)
);

/**
 * Qué dicen las flechas según la vista. En el mes hablan de meses —y así lo
 * dejan las claves de siempre—; en las demás vistas son genéricas, porque lo
 * que mueven cambia (un día, una semana, un año).
 */
const navLabels = computed(() =>
	view.value === 'month' ? {} : { previousLabel: t('nav.previous'), nextLabel: t('nav.next') }
);

/** El año que mira la vista de año: el de `anchor`, en la zona de la agenda. */
const yearNumber = computed(() => civilDe(anchor.value, zona.value).anio);

/**
 * La columna que se mira con la ventana angosta (`tools/narrow-layout.ts`).
 * Se arranca por el mes, que es lo que se viene a ver; las cuentas quedan un
 * paso atrás.
 */
const pane = ref<Pane>('month');

/**
 * Pasa a otra columna y le lleva el foco a su botón de ir o volver: la que se
 * deja se oculta, y un foco en algo oculto se pierde. Con la ventana ancha ese
 * botón no se muestra y el foco se queda donde estaba.
 */
async function go(next: Pane) {
	pane.value = next;
	await nextTick();
	const target = document.querySelector<HTMLElement>(`[data-nav="${next}"] button`);
	target?.focus();
}

/**
 * De qué lado entra el período nuevo al cambiar de mes, semana o día:
 * adelante entra por la derecha y atrás por la izquierda, y el que se va sale
 * hacia el lado contrario. Se fija **en el mismo turno** que se mueve el foco,
 * para que el `Transition` que está saliendo ya lo lea.
 */
const slideFrom = ref<TransitionSide>('right');

function onPrevious() {
	slideFrom.value = 'left';
	void goPrevious();
}

function onNext() {
	slideFrom.value = 'right';
	void goNext();
}

/**
 * Las listas que se pueden llevar al día de hoy: el mes como agenda —con la
 * ventana angosta— y la vista de agenda. Las dos son `MonthAgenda`, y sólo una
 * existe por vez según la vista.
 */
const monthAgenda = ref<InstanceType<typeof MonthAgenda> | null>(null);
const agendaView = ref<InstanceType<typeof MonthAgenda> | null>(null);

/** Lleva la lista al día de hoy, en las vistas que son una lista. */
function scrollListToToday() {
	monthAgenda.value?.showToday();
	agendaView.value?.showToday();
}

/**
 * «Hoy»: lleva el foco al día de hoy y, en las vistas de lista, la deja en él.
 *
 * Después de cargar y de que se dibuje: el día de hoy y sus eventos llegan con
 * la carga, y la lista no está hasta que la vista se volvió a dibujar.
 */
async function onToday() {
	const before = title.value;
	slideFrom.value = new Date() >= anchor.value ? 'right' : 'left';
	// Si cambia de período, la lista nueva todavía no existe —entra cuando
	// termina de salir la vieja— y se lleva a hoy al aparecer (`onPeriodEnter`, al montarse).
	scrollOnEnter = true;
	await goToToday();
	await nextTick();
	if (title.value === before) {
		scrollOnEnter = false;
		scrollListToToday();
	}
}

/** Ver `onToday`. */
let scrollOnEnter = false;
function onPeriodEnter() {
	if (!scrollOnEnter) return;
	scrollOnEnter = false;
	void nextTick(scrollListToToday);
}

onMounted(async () => {
	await cargar();
	// Las tareas de la grilla, en paralelo con el resto del arranque: las que
	// vencen se dibujan en su día y se les puede reservar el rato.
	void cargarTareas();
	// Se abre en hoy: con la ventana angosta —o en la agenda— la lista arranca
	// en el día de hoy y no en el primero del mes, como en un teléfono.
	await nextTick();
	scrollListToToday();
	// El ruteo de un `.ics`: el aviso del backend no trae el evento, sólo dice
	// «vení a buscar lo que haya»; se drena la cola con `tomar_ics_pendiente`. Se
	// registra el oyente y después se drena lo del arranque, para no perder nada
	// que haya llegado antes de montar.
	desuscribirIcs = await listen(EVENTO_ABRIR_ICS, () => {
		void drenarPendientes();
	});
	await drenarPendientes();
});

/** Trae los `.ics` pendientes del backend y los abre o encola, en orden. */
async function drenarPendientes() {
	const pendientes = await invoke<ImportedEvent[]>('tomar_ics_pendiente');
	for (const ev of pendientes) {
		recibirImport(ev);
	}
}

onUnmounted(() => {
	desuscribirIcs?.();
});
</script>

<template>
  <WindowAppLayout>
    <!-- El icono de la aplicación, a la izquierda de todo, como en el resto del
         escritorio. Va en `identidad`: cuando la barra queda a un costado, es la
         única parte que no se desplaza con lo demás. -->
    <template #identidad>
      <ThemeIcon name="calendar" :size="24" :alt="t('app.nombre')" />
    </template>

    <!-- El selector de parte —calendario o tareas—, y las acciones del calendario
         (agregar, actualizar), junto a los botones de la ventana. Las acciones de
         las tareas van en su propia barra, dentro de la vista. -->
    <template #acciones>
      <SegmentedControl
        variant="chips"
        :model-value="mode"
        :options="modeOptions"
        :label="t('modo.label')"
        @change="setMode" />
      <template v-if="mode === 'calendar'">
        <span v-if="cargando" class="text-tx-muted text-xs" role="status">
          {{ t('calendario.cargando') }}
        </span>
        <!-- Agregar un evento. Sólo si hay algún calendario donde escribir. -->
        <ActionButton
          v-if="canCreate && !sinPermiso"
          variant="ghost"
          label=""
          icon="list-add"
          :icon-alt="t('editor.crear')"
          :title="t('editor.crear')"
          :disabled="cargando"
          @click="openCreate()" />
        <!-- Agregar un objetivo (hábito recurrente). Mismo requisito que crear
             un evento: algún calendario donde escribir. -->
        <ActionButton
          v-if="canCreate && !sinPermiso"
          variant="ghost"
          label=""
          icon="starred"
          :icon-alt="t('objetivo.crear')"
          :title="t('objetivo.crear')"
          :disabled="cargando"
          @click="openGoal()" />
        <ActionButton
          variant="ghost"
          label=""
          icon="view-refresh"
          :icon-alt="t('calendario.actualizar')"
          :title="t('calendario.actualizar')"
          :disabled="cargando"
          @click="onRefresh()" />
      </template>
    </template>

    <!-- El título del período entre sus flechas, centrado en el hueco de la
         barra. Con la ventana angosta no hay lugar ni para el título: se muda a
         la tira de arriba de la vista (ver abajo) y la barra se queda con el
         icono, actualizar y los tres controles de la ventana. -->
    <template #barra="{ narrow }">
      <div v-if="!narrow && mode === 'calendar'" class="m-auto flex min-w-0 items-center gap-2">
        <MonthNavigation
          :title="title"
          v-bind="navLabels"
          @previous="onPrevious()"
          @next="onNext()" />
        <ActionButton
          variant="secondary"
          size="sm"
          class="shrink-0"
          :label="t('calendario.hoy')"
          @click="onToday()" />
      </div>
    </template>

    <!-- Las tareas: la última pieza de M3. Su propia vista, con su lista y su
         formulario; reusa el badge, el conflicto y el «sin permiso» del
         calendario. Comparte la zona de la agenda y el volver a pedir el permiso,
         que es el mismo del área. -->
    <RevealTransition mode="out-in">
    <TasksView v-if="mode === 'tasks'" :zone="zona" :reask="pedirPermisoDeNuevo" />

    <!-- El calendario. Una sola caja con la misma fila que la ventana, para que
         el cambio de parte tenga un único elemento que entrar y salir. -->
    <div v-else class="flex min-h-0 min-w-0 flex-1 gap-1">
    <!-- Sin permiso para leer el almacén, el calendario queda vacío y sin
         salida: en vez de la cuadrícula y el panel vacíos, un estado que lo dice
         y el botón que vuelve a abrir el diálogo. Ocupa la fila entera, así que
         con la ventana angosta se ve igual —una sola cosa centrada—. -->
    <div v-if="sinPermiso" class="flex min-h-0 min-w-0 flex-1 items-center justify-center">
      <EmptyState
        icon="dialog-password"
        :title="t('permiso.titulo')"
        :note="t('permiso.descripcion')">
        <div class="flex min-w-0 flex-col items-center gap-2">
          <ActionButton
            variant="primary"
            :label="t('permiso.pedir')"
            :loading="pidiendoPermiso"
            @click="reclamarPermiso" />
          <!-- El motivo de que no se pudiera ni reabrir el diálogo —el techo, un
               recurso ajeno—, debajo del botón y anunciado para el lector de
               pantalla. -->
          <p v-if="avisoPermiso" class="max-w-prose text-body-s text-tx-muted" role="status">
            {{ avisoPermiso }}
          </p>
        </div>
      </EmptyState>
    </div>

    <!-- Las secciones separadas por aire: cada una es una superficie redondeada. -->
    <template v-else>
    <AccountsPanel
      :class="paneClass('accounts', pane)"
      :accounts="cuentas"
      :calendars="calendarios"
      :hidden-calendars="hiddenCalendars"
      :categories="categories"
      :hidden-categories="hiddenCategories"
      :notices="avisosMostrados"
      :sync-statuses="syncStatuses"
      :refresh-failures="refreshFailures"
      :zone="zona"
      :chosen-zone="zonaElegida"
      :system-zone="zonaDelSistema"
      :foreign-zone="zonaAjena"
      @choose-zone="elegirZona"
      @toggle-calendar="toggleCalendarVisibility"
      @set-color="onSetColor"
      @toggle-category="toggleCategoryVisibility"
      @forward="go('month')" />

    <!-- La columna principal: el selector de vista arriba, y debajo la vista
         elegida. Con la ventana ancha el envoltorio no se nota; con la angosta
         lleva además la tira con el botón de las cuentas, «Hoy» y el período. -->
    <div
      data-pane="month"
      class="flex min-h-0 min-w-0 flex-1 flex-col gap-1"
      :class="paneClass('month', pane)">
      <!-- El selector de vista, con cualquier ancho. -->
      <div class="shrink-0">
        <ViewSwitcher :model-value="view" @change="setView" />
      </div>

      <!-- El progreso de los objetivos de la semana: «2 de 3» por hábito. Sólo
           aparece si hay objetivos con su especificación leída. -->
      <section
        v-if="goalsView.length"
        class="shrink-0 flex flex-wrap gap-2 px-1"
        :aria-label="t('objetivo.progresoTitulo')">
        <Badge
          v-for="g in goalsView"
          :key="g.id"
          :tone="g.done >= g.total ? 'success' : 'neutral'">
          {{ g.name }} · {{ t('objetivo.progreso').replace('{0}', String(g.done)).replace('{1}', String(g.total)) }}
        </Badge>
      </section>

      <!-- La tira de la ventana angosta: el botón de las cuentas, «Hoy» y el
           período entre sus flechas, que en la barra ya no entran. En dos
           renglones mientras la fila no da para uno, y en uno desde 22 rem. -->
      <div class="@container/strip shrink-0" :class="NARROW_ONLY">
        <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-1">
          <div class="col-start-1 row-start-1 flex" data-nav="month">
            <ActionButton
              variant="ghost"
              size="sm"
              icon="go-previous"
              icon-type="symbol"
              :label="t('nav.accounts')"
              @click="go('accounts')" />
          </div>
          <ActionButton
            variant="secondary"
            size="sm"
            class="col-start-3 row-start-1"
            :label="t('calendario.hoy')"
            @click="onToday()" />
          <MonthNavigation
            fluid
            v-bind="navLabels"
            class="col-span-3 row-start-2 @min-[22rem]/strip:col-span-1 @min-[22rem]/strip:col-start-2 @min-[22rem]/strip:row-start-1"
            :title="title"
            @previous="onPrevious()"
            @next="onNext()" />
        </div>
      </div>

      <!-- Cambiar de vista (día, semana, mes, año, agenda) es un cambio de
           sección: sale una y entra la otra. Dentro, cambiar de período con las
           flechas desliza hacia el lado de la flecha. Las dos `Transition` dejan
           salir lo viejo tal como estaba (se desmonta al cambiar la clave), así
           que la vista que se va no se vacía al llegar los eventos del período
           nuevo. -->
      <RevealTransition mode="out-in">
        <div :key="view" class="flex min-h-0 min-w-0 flex-1 flex-col">
          <SlideTransition :direction="slideFrom" mode="out-in">
            <div
              :key="title"
              class="flex min-h-0 min-w-0 flex-1 flex-col"
              @vue:mounted="onPeriodEnter">
              <!-- La vista elegida. El mes muestra la cuadrícula con la ventana ancha y
                   la agenda con la angosta (siete columnas de 30 px cortan los eventos);
                   las demás vistas se acomodan solas a cualquier ancho. -->
              <template v-if="view === 'month'">
                <MonthGrid :class="WIDE_ONLY" :days="dias" :zone="zona" :events-of="eventsOf" :tasks="tareas" />
                <MonthAgenda
                  ref="monthAgenda"
                  :class="NARROW_ONLY"
                  :days="dias"
                  :zone="zona"
                  :events-of="eventsOf"
                  @open="openEvent" />
              </template>
              <template v-else-if="view === 'day' || view === 'days' || view === 'week'">
                <TimeGridView
                  :class="WIDE_ONLY"
                  :days="dias"
                  :zone="zona"
                  :events-of="eventsOf"
                  :tasks="tareas"
                  @open="openEvent"
                  @change="onTimeChange"
                  @goal-done="onGoalDone"
                  @task-change="onTaskChange" />
                <ColumnsView
                  :class="NARROW_ONLY"
                  :days="dias"
                  :zone="zona"
                  :events-of="eventsOf"
                  @open="openEvent"
                  @goal-done="onGoalDone" />
              </template>
              <YearView
                v-else-if="view === 'year'"
                :year="yearNumber"
                :zone="zona"
                :events-of="eventsOf"
                @select-day="(fecha) => show(fecha, 'day')"
                @select-month="(fecha) => show(fecha, 'month')" />
              <!-- La agenda como vista propia es la misma lista del mes angosto
                   (`MonthAgenda`), ahora con cualquier ancho. -->
              <MonthAgenda
                v-else
                ref="agendaView"
                :days="dias"
                :zone="zona"
                :events-of="eventsOf"
                @open="openEvent" />
            </div>
          </SlideTransition>
        </div>
      </RevealTransition>
    </div>
    </template>
    </div>
    </RevealTransition>

    <!-- El formulario de crear / editar / borrar, flotante dentro de la ventana.
         Vive fuera del `v-if`/`v-else` de arriba para que no se desmonte al
         recargar el mes mientras está abierto. -->
    <EventDialog
      v-model:open="dialogOpen"
      :mode="dialogMode"
      :calendars="calendarios"
      :zone="zona"
      :event="dialogEvent"
      :import-event="importEvent"
      :default-day="focusDay"
      :error="dialogError"
      :busy="dialogBusy"
      :respond="onRespond"
      @submit="onSubmit"
      @delete-event="onDeleteEvent"
      @resolve-conflict="openConflict" />

    <!-- La comparación «la mía / la del servidor» de un evento en conflicto,
         flotante dentro de la ventana. Como el formulario, vive fuera del
         `v-if`/`v-else` para que no se desmonte al recargar el mes. -->
    <ConflictDialog
      v-model:open="conflictOpen"
      :event="conflictEvent"
      :load="getConflict"
      :error="conflictError"
      :busy="conflictBusy"
      @resolve="onResolveConflict" />

    <!-- El formulario de crear un objetivo (hábito recurrente), flotante dentro
         de la ventana. -->
    <GoalDialog
      v-model:open="goalDialogOpen"
      :calendars="calendarios"
      :error="goalError"
      :busy="goalBusy"
      @submit="onGoalSubmit" />
  </WindowAppLayout>
</template>
