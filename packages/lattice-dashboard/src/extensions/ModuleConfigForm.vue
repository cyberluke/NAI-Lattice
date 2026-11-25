<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  defaultsFromSchema,
  validateConfigValues,
  type ModuleConfigSchema,
} from './manifest';

const props = defineProps<{
  schema: ModuleConfigSchema;
  modelValue: Record<string, unknown>;
  applyLabel?: string;
  disabled?: boolean;
}>();

const emit = defineEmits<{ apply: [config: Record<string, unknown>] }>();

const draft = ref<Record<string, unknown>>({ ...props.modelValue });
const error = ref<string | null>(null);
const fields = computed(() => Object.entries(props.schema.properties));

watch(
  () => props.modelValue,
  (value) => {
    draft.value = { ...value };
    error.value = null;
  },
  { deep: true },
);

function updateField(key: string, value: unknown): void {
  draft.value = { ...draft.value, [key]: value };
}

function inputValue(key: string): string {
  const value = draft.value[key];
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  return '';
}

function apply(): void {
  const validated = validateConfigValues(props.schema, draft.value);
  if (!validated.ok) {
    error.value = validated.errors[0] ?? 'invalid configuration';
    return;
  }
  error.value = null;
  emit('apply', validated.config);
}

function reset(): void {
  draft.value = defaultsFromSchema(props.schema);
  error.value = null;
}
</script>

<template>
  <form class="config-form" @submit.prevent="apply">
    <label v-for="[key, field] in fields" :key="key" class="config-field">
      <span class="config-label" :title="field.description ?? field.title">{{ field.title }}</span>
      <select
        v-if="field.type === 'enum'"
        :value="String(draft[key] ?? field.default ?? '')"
        :disabled="disabled"
        @change="updateField(key, ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="value in field.values" :key="value" :value="value">{{ value }}</option>
      </select>
      <input
        v-else-if="field.type === 'boolean'"
        type="checkbox"
        :checked="draft[key] === true"
        :disabled="disabled"
        @change="updateField(key, ($event.target as HTMLInputElement).checked)"
      />
      <input
        v-else-if="field.type === 'number'"
        type="number"
        :value="inputValue(key)"
        :min="field.min"
        :max="field.max"
        :disabled="disabled"
        @input="updateField(key, ($event.target as HTMLInputElement).valueAsNumber)"
      />
      <input
        v-else
        type="text"
        :value="inputValue(key)"
        :maxlength="field.maxLength"
        :disabled="disabled"
        @input="updateField(key, ($event.target as HTMLInputElement).value)"
      />
    </label>
    <p v-if="error !== null" class="config-error" role="alert">{{ error }}</p>
    <div class="config-actions">
      <button type="submit" :disabled="disabled">{{ applyLabel ?? 'APPLY' }}</button>
      <button type="button" :disabled="disabled" @click="reset">DEFAULTS</button>
    </div>
  </form>
</template>

<style scoped>
.config-form {
  display: grid;
  gap: var(--nai-space-3);
}

.config-field {
  display: grid;
  grid-template-columns: minmax(100px, 0.9fr) minmax(120px, 1.1fr);
  align-items: center;
  gap: var(--nai-space-4);
  min-height: 24px;
}

.config-label {
  overflow: hidden;
  color: var(--nai-muted);
  font-size: var(--nai-font-size-xs);
  letter-spacing: 0.2px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.config-field input,
.config-field select {
  height: 22px;
  min-width: 0;
  padding: 0 var(--nai-space-3);
  border: var(--nai-hairline) solid var(--nai-line);
  border-radius: 0;
  background: var(--nai-panel-2);
  color: var(--nai-fg);
  font-family: var(--nai-font-ui);
  font-size: var(--nai-font-size-xs);
}

.config-field input[type='checkbox'] {
  width: 14px;
  height: 14px;
  justify-self: start;
  accent-color: var(--nai-accent);
}

.config-field input:focus-visible,
.config-field select:focus-visible {
  border-color: var(--nai-focus);
  outline: none;
}

.config-error {
  margin: 0;
  color: var(--nai-bad);
  font-size: var(--nai-font-size-xs);
}

.config-actions {
  display: flex;
  gap: var(--nai-space-3);
  justify-content: flex-end;
}

.config-actions button {
  height: 22px;
  padding: 0 var(--nai-space-4);
  border: var(--nai-hairline) solid var(--nai-line-strong);
  border-radius: 0;
  background: transparent;
  color: var(--nai-muted);
  font-family: var(--nai-font-ui);
  font-size: 9px;
  letter-spacing: 0.6px;
}

.config-actions button[type='submit'] {
  border-color: var(--nai-accent);
  color: var(--nai-accent);
}

.config-actions button:hover:not(:disabled) {
  background: var(--nai-hover);
}

.config-actions button:disabled {
  opacity: 0.5;
}
</style>
