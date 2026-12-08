<script lang="ts" setup>
/**
 * El formulario de crear un objetivo (`vasak-calendar#10`, Fase 1).
 *
 * Es un diálogo flotante con el estilo de Once UI que traen los componentes de
 * `vue-libvasak`: no dibuja controles propios. La lógica de armar y validar la
 * especificación vive en `tools/goals.ts`, probada aparte; acá queda sólo juntar
 * lo que escribe la persona y mostrar lo que falta. Al aceptar, emite la
 * especificación, el nombre y el calendario destino; el padre escribe la
 * plantilla y los bloques de la semana.
 */
import { useI18n } from '@vasakgroup/tauri-plugin-i18n';
import {
	ActionButton,
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	FormGroup,
	SelectField,
	SwitchRow,
	TextInput,
} from '@vasakgroup/vue-libvasak';
import { computed, reactive, watch } from 'vue';
import type { Calendario } from '@/composables/use-calendario';
import type { GoalSpec } from '@/tools/goals';

const props = withDefaults(
	defineProps<{
		open: boolean;
		/** Los calendarios donde se puede escribir. */
		calendars: Calendario[];
		/** El mensaje de un fallo al escribir, ya traducido, que decide el padre. */
		error?: string;
		/** Mientras la escritura está en curso: desactiva los botones. */
		busy?: boolean;
	}>(),
	{ error: '', busy: false }
);

const emit = defineEmits<{
	'update:open': [open: boolean];
	/** Crear: la especificación, el nombre del hábito y el calendario destino. */
	submit: [value: { spec: GoalSpec; name: string; calendar: string }];
}>();

const { t } = useI18n();

/** Los días de la semana, de lunes a domingo, con su número (0 = domingo). */
const WEEKDAYS: { value: number; key: string }[] = [
	{ value: 1, key: 'lun' },
	{ value: 2, key: 'mar' },
	{ value: 3, key: 'mie' },
	{ value: 4, key: 'jue' },
	{ value: 5, key: 'vie' },
	{ value: 6, key: 'sab' },
	{ value: 0, key: 'dom' },
];

/** Lo que junta el formulario. Reactivo para que los campos lo escriban. */
const form = reactive({
	name: '',
	calendar: '',
	perPeriod: 3,
	blockMinutes: 30,
	fromHour: 9,
	toHour: 18,
	days: new Set<number>([1, 3, 5]),
});

const calendarOptions = computed(() =>
	props.calendars.map((c) => ({ label: c.nombre, value: c.url }))
);

/** Las veces por semana que se ofrecen: de 1 a 7. */
const perPeriodOptions = computed(() =>
	Array.from({ length: 7 }, (_, i) => ({ label: String(i + 1), value: i + 1 }))
);

/** Las duraciones de bloque que se ofrecen, en minutos. */
const blockOptions = computed(() =>
	[15, 30, 45, 60, 90, 120].map((m) => ({
		label: t('objetivo.minutos').replace('{0}', String(m)),
		value: m,
	}))
);

/** Las horas de 0 a 23 para el comienzo, y de 1 a 24 para el fin del rango. */
const fromOptions = computed(() =>
	Array.from({ length: 24 }, (_, h) => ({ label: `${String(h).padStart(2, '0')}:00`, value: h }))
);
const toOptions = computed(() =>
	Array.from({ length: 24 }, (_, i) => ({
		label: `${String(i + 1).padStart(2, '0')}:00`,
		value: i + 1,
	}))
);

function toggleDay(value: number, on: boolean) {
	if (on) {
		form.days.add(value);
	} else {
		form.days.delete(value);
	}
}

/** Si la duración elegida entra en la ventana horaria (`hasta - desde`). */
const durationFits = computed(() => form.blockMinutes <= (form.toHour - form.fromHour) * 60);

/** Si lo que hay alcanza para crear: nombre, calendario, al menos un día y un rango válido. */
const canSave = computed(
	() =>
		form.name.trim().length > 0 &&
		form.calendar.length > 0 &&
		form.days.size > 0 &&
		form.fromHour < form.toHour &&
		durationFits.value
);

function reset() {
	form.name = '';
	form.calendar = props.calendars[0]?.url ?? '';
	form.perPeriod = 3;
	form.blockMinutes = 30;
	form.fromHour = 9;
	form.toHour = 18;
	form.days = new Set<number>([1, 3, 5]);
}

// Al abrir, arrancar limpio y con el primer calendario elegido.
watch(
	() => props.open,
	(open) => {
		if (open) {
			reset();
		}
	}
);

function close() {
	emit('update:open', false);
}

function onSave() {
	if (!canSave.value) {
		return;
	}
	const spec: GoalSpec = {
		perPeriod: form.perPeriod,
		blockMinutes: form.blockMinutes,
		hours: [form.fromHour, form.toHour],
		days: [...form.days].sort((a, b) => a - b),
		period: 'week',
	};
	emit('submit', { spec, name: form.name.trim(), calendar: form.calendar });
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent size="lg">
      <DialogHeader closable>
        <DialogTitle>{{ t('objetivo.titulo') }}</DialogTitle>
      </DialogHeader>

      <DialogBody>
        <div class="flex flex-col gap-4">
          <FormGroup :label="t('objetivo.nombre')" v-slot="{ id }">
            <TextInput
              :id="id"
              v-model="form.name"
              :placeholder="t('objetivo.nombrePlaceholder')"
              :disabled="busy" />
          </FormGroup>

          <FormGroup :label="t('objetivo.calendario')" v-slot="{ id }">
            <SelectField :id="id" v-model="form.calendar" :options="calendarOptions" :disabled="busy" />
          </FormGroup>

          <div class="@container">
            <div class="flex flex-col gap-4 @sm:flex-row">
              <FormGroup :label="t('objetivo.vecesPorSemana')" v-slot="{ id }" class="flex-1">
                <SelectField :id="id" v-model="form.perPeriod" :options="perPeriodOptions" :disabled="busy" />
              </FormGroup>
              <FormGroup :label="t('objetivo.duracion')" v-slot="{ id }" class="flex-1">
                <SelectField :id="id" v-model="form.blockMinutes" :options="blockOptions" :disabled="busy" />
              </FormGroup>
            </div>
          </div>

          <div class="@container">
            <div class="flex flex-col gap-4 @sm:flex-row">
              <FormGroup :label="t('objetivo.desde')" v-slot="{ id }" class="flex-1">
                <SelectField :id="id" v-model="form.fromHour" :options="fromOptions" :disabled="busy" />
              </FormGroup>
              <FormGroup :label="t('objetivo.hasta')" v-slot="{ id }" class="flex-1">
                <SelectField :id="id" v-model="form.toHour" :options="toOptions" :disabled="busy" />
              </FormGroup>
            </div>
          </div>

          <fieldset class="flex flex-col gap-1">
            <legend class="mb-1 text-body-s font-semibold text-tx-muted">{{ t('objetivo.dias') }}</legend>
            <SwitchRow
              v-for="d in WEEKDAYS"
              :key="d.value"
              :model-value="form.days.has(d.value)"
              :label="t(`objetivo.dia.${d.key}`)"
              :disabled="busy"
              @update:model-value="toggleDay(d.value, $event)" />
          </fieldset>

          <p
            v-if="form.fromHour < form.toHour && !durationFits"
            class="text-body-s text-tx-muted"
            role="status">
            {{ t('objetivo.duracionNoEntra') }}
          </p>

          <p v-if="error" class="text-body-s text-tx-muted" role="status">{{ error }}</p>
        </div>
      </DialogBody>

      <DialogFooter>
        <ActionButton variant="secondary" :label="t('editor.cancelar')" :disabled="busy" @click="close" />
        <ActionButton
          variant="primary"
          :label="t('objetivo.crear')"
          :loading="busy"
          :disabled="busy || !canSave"
          @click="onSave" />
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
