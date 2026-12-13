<script setup lang="ts">
import { breakpointsTailwind, useBreakpoints } from '@vueuse/core'

const emit = defineEmits<{ copy: [text: string] }>()

// Solo este panel se actualiza con cada parcial del reconocimiento de voz.
const { transcription, setTranscriptionActive } = useRealtime()
const visible = useBreakpoints(breakpointsTailwind, { ssrWidth: breakpointsTailwind.lg }).greaterOrEqual('lg')
const MAX_TRANSCRIPTION_LENGTH = 5000
const transcriptionHistory = computed(() => (transcription.value.final || '').slice(-MAX_TRANSCRIPTION_LENGTH))

const copyLastParagraph = () => {
  const last = transcriptionHistory.value.trimEnd().split('\n').pop()
  if (last) emit('copy', last)
}
</script>

<template>
  <aside v-if="visible" class="hidden lg:flex flex-col h-full w-[420px] xl:w-[500px] bg-muted/40 text-foreground border-l border-border/60 shrink-0">
    <div class="flex items-center justify-between gap-3 px-7 pt-7 pb-5">
      <h2 class="text-xl font-bold tracking-tight">Transcripción en vivo</h2>
    </div>

    <LiveTranscript
      :final="transcriptionHistory"
      :interim="transcription.interim || ''"
      copyable
      @copy="emit('copy', $event)"
    />

    <div class="p-7 pt-4 space-y-3 border-t border-border/50">
      <button
        @click="setTranscriptionActive(!transcription.active)"
        class="w-full inline-flex items-center justify-center gap-2 text-base font-semibold px-4 py-3.5 rounded-xl transition-colors active:scale-[0.99]"
        :class="transcription.active ? 'bg-red-500 text-white hover:bg-red-600' : 'bg-primary text-primary-foreground hover:bg-primary/90'"
      >
        <Icon :name="transcription.active ? 'tabler:player-stop' : 'tabler:player-play'" class="size-5" />
        {{ transcription.active ? 'Quitar de la pantalla' : 'Mostrar en pantalla' }}
      </button>
      <button
        v-if="transcriptionHistory"
        @click="copyLastParagraph"
        class="w-full inline-flex items-center justify-center gap-2 text-sm font-medium px-4 py-2.5 rounded-xl text-muted-foreground hover:text-foreground hover:bg-foreground/5 transition-colors"
      >
        <Icon name="tabler:copy" class="size-4" />
        Copiar último fragmento al editor
      </button>
    </div>
  </aside>
</template>
