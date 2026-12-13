import { onMounted, onUnmounted } from 'vue'

export interface ParsedSong {
    id: string;
    title: string;
    type: string;
    nh: number;
    lines: string[];
    quickActions: { text: string; index: number }[];
}

export interface SessionState {
    live: boolean;
    openedAt: number;
    lastActivity: number;
}

export interface ViewerConfig {
    /** Escala del texto del visor en % (100 = base), compartida por letra y anuncios. */
    fontSize: number;
}

export const DEFAULT_CONFIG: ViewerConfig = { fontSize: 100 }

// Single instance of connections for the application
let sharedWS: WebSocket | null = null
let reconnectAttempt = 0
let pending: { type: string; data: any; to?: string }[] = []
// ID del arranque del backend; si cambia en localStorage el backend se reinició y hay que recargar
const SERVER_INSTANCE_KEY = 'realtime:serverInstanceId'

export const useRealtime = () => {
  const api = useApi()
  
  // Compartir el estado entre todas las instancias del composable usando useState
  const isConnected = useState('realtime:isConnected', () => false)
  const connectionStatus = useState<'disconnected' | 'connecting' | 'connected'>('realtime:status', () => 'disconnected')
  const connectionId = useState('realtime:connectionId', () => '')
  const viewerActive = useState('realtime:viewerActive', () => false)
  const activeLine = useState('realtime:activeLine', () => '')
  const activeCantoId = useState('realtime:activeCantoId', () => '')
  const activeIndex = useState('realtime:activeIndex', () => 0)
  const activeSong = useState<ParsedSong | null>('realtime:activeSong', () => null)
  const announcement = useState('realtime:announcement', () => ({
    text: '',
    active: false,
    topic: 'ANUNCIO'
  }))
  const transcription = useState('realtime:transcription', () => ({
    active: false,
    producing: false,
    final: '',
    interim: ''
  }))
  /** Config dinámica del visor, controlada por el server (evento configChange). */
  const config = useState<ViewerConfig>('realtime:config', () => ({ ...DEFAULT_CONFIG }))
  /** Marca de tiempo del servidor para el último cambio en anuncio (ms). */
  const lastAnnouncementUpdate = useState('realtime:lastAnnouncementUpdate', () => 0)
  /** Incrementa cada vez que el server pide refrescar historial. */
  const historyRefreshVersion = useState('realtime:historyRefreshVersion', () => 0)
  const session = useState<SessionState>('realtime:session', () => ({ live: false, openedAt: 0, lastActivity: 0 }))

  const handleMessage = (payload: string) => {
    try {
      const msg = JSON.parse(payload)
      const { type, data, from, to } = msg
      
      // If the message is targeted to someone else, ignore it
      if (to && to !== connectionId.value) {
        return
      }
      
      switch (type) {
        case 'initial':
          connectionId.value = data.connectionId || ''
          viewerActive.value = data.viewerActive
          activeLine.value = data.activeLine
          activeCantoId.value = data.activeCantoId
          activeIndex.value = data.activeIndex
          activeSong.value = renameSpecialHeader(data.activeSong) || null
          announcement.value = data.announcement || { text: '', active: false }
          config.value = { ...DEFAULT_CONFIG, ...(data.config || {}) }
          transcription.value = data.transcription || { active: false, producing: false, final: '', interim: '' }
          if (data.session) session.value = data.session
          lastAnnouncementUpdate.value =
            typeof data.lastAnnouncementUpdate === 'number' && !Number.isNaN(data.lastAnnouncementUpdate)
              ? data.lastAnnouncementUpdate
              : Date.now()

          // ponytail: si el backend se reinició (uuid distinto al almacenado) recargar
          // para tomar los cambios del server; un blip de red no cambia el uuid, así que no recarga
          if (data.serverInstanceId) {
            const known = localStorage.getItem(SERVER_INSTANCE_KEY)
            // La página de transcripción no se recarga: cortaría el reconocimiento de voz en curso.
            // No se guarda el nuevo ID, así la próxima página que se abra sí detecta el reinicio y recarga.
            const isTranscribing = location.pathname.startsWith('/transcripcion')
            if (known && known !== data.serverInstanceId) {
              if (isTranscribing) {
                console.log('[Realtime] Backend reiniciado — recarga omitida en /transcripcion')
              } else {
                localStorage.setItem(SERVER_INSTANCE_KEY, data.serverInstanceId)
                console.log('[Realtime] Backend reiniciado — recargando en 7s')
                setTimeout(() => location.reload(), 7000)
              }
            } else if (!known) {
              localStorage.setItem(SERVER_INSTANCE_KEY, data.serverInstanceId)
            }
          }
          break

        case 'viewerActive':
          viewerActive.value = data
          break
        
        case 'line':
          activeLine.value = data
          break

        case 'activeSong':
          console.log('[Realtime] Received ActiveSong:', data)
          activeSong.value = renameSpecialHeader(data)
          if (data) {
              activeCantoId.value = data.id
          }
          break

        case 'index':
          activeIndex.value = data
          break

        case 'announcement':
          console.log('[Realtime] Received Announcement:', data)
          announcement.value = data
          lastAnnouncementUpdate.value =
            typeof msg.lastAnnouncementUpdate === 'number' && !Number.isNaN(msg.lastAnnouncementUpdate)
              ? msg.lastAnnouncementUpdate
              : Date.now()
          break

        case 'configChange':
          config.value = { ...config.value, ...data }
          break

        case 'transcriptionState':
          transcription.value = data
          break

        case 'transcriptionUpdate':
          // Los parciales pueden omitir el texto ya confirmado. Una cadena vacía sí lo borra.
          if (typeof data.final === 'string') transcription.value.final = data.final
          transcription.value.interim = data.interim
          break

        case 'historyRefresh':
          historyRefreshVersion.value++
          break

        case 'sessionState':
          session.value = data
          break
      }
    } catch (e) {
      console.error('[Realtime] Error parsing message:', e)
    }
  }

  const tryWebSocket = async (): Promise<void> => {
    return new Promise(async (resolve, reject) => {
        const url = new URL(await api.getWsUrl())
        url.searchParams.set('partialTranscripts', '1')
        console.log('[Realtime] Intentando WebSocket:', url.pathname)
        
        const ws = new WebSocket(url)
        sharedWS = ws

        const timeout = setTimeout(() => {
            if (ws.readyState !== WebSocket.OPEN) {
                ws.close()
                reject(new Error('WS Timeout'))
            }
        }, 10000)

        ws.onopen = () => {
            clearTimeout(timeout)
            console.log('[Realtime] WebSocket connected')
            isConnected.value = true
            connectionStatus.value = 'connected'
            // ponytail: sin reload en reconnect — el mensaje 'initial' re-sincroniza todo el estado
            reconnectAttempt = 0
            // vaciar cola pendiente
            for (const p of pending) {
              ws.send(JSON.stringify({ type: p.type, data: p.data, from: connectionId.value, to: p.to }))
            }
            pending = []
            resolve()
        }

        ws.onmessage = (event) => {
            handleMessage(event.data)
        }

        ws.onerror = (err) => {
            clearTimeout(timeout)
            reject(err)
        }

        ws.onclose = () => {
            sharedWS = null
            isConnected.value = false
            connectionStatus.value = 'disconnected'
            // ponytail: siempre reintentar, sin importar si llegamos a conectar
            reconnectAttempt++
            const delay = Math.min(1000 * Math.pow(2, reconnectAttempt - 1), 10000)
            console.log(`[Realtime] Reconnecting in ${delay}ms (attempt ${reconnectAttempt})`)
            setTimeout(() => connect(), delay)
        }
    })
  }

  const connect = async () => {
    if (import.meta.server) return
    if (sharedWS?.readyState === WebSocket.OPEN || sharedWS?.readyState === WebSocket.CONNECTING) return

    connectionStatus.value = 'connecting'

    try {
        await tryWebSocket()
    } catch (wsErr) {
        console.error('[Realtime] Error en la conexión WebSocket:', wsErr)
        isConnected.value = false
        connectionStatus.value = 'disconnected'
        // ponytail: el retry lo maneja ws.onclose (único punto de retry)
    }
  }

  const disconnect = () => {
    if (sharedWS) {
      sharedWS.close()
      sharedWS = null
    }
    isConnected.value = false
    connectionStatus.value = 'disconnected'
    reconnectAttempt = 0
  }

  const sendEvent = (type: string, data: any, to?: string) => {
    // ponytail: WS directo, mitad de latencia vs HTTP POST round-trip
    const msg = JSON.stringify({ type, data, from: connectionId.value, to })
    if (sharedWS?.readyState === WebSocket.OPEN) {
      sharedWS.send(msg)
    } else {
      pending.push({ type, data, to })
    }
  }

  const sendLine = (line: string) => {
    sendEvent('newLine', line)
    activeLine.value = line
  }

  const sendCanto = (id: string) => {
    // ponytail: optimistic — el server resuelve el parse del song,
    // pero seteamos el ID y reseteamos índice para feedback inmediato
    activeCantoId.value = id
    activeIndex.value = 0
    activeLine.value = ''
    activeSong.value = null
    sendEvent('changeCanto', id)
  }

  const sendIndex = (index: number) => {
    sendEvent('changeIndex', index)
    activeIndex.value = index
  }

  const changeViewerState = (state: boolean) => {
    sendEvent('view', state)
    viewerActive.value = state
    if (state) announcement.value.active = false
  }

  const setAnnouncement = (data: { text: string, active: boolean, topic?: string }) => {
    // Optimistic Update
    announcement.value = {
      ...announcement.value,
      ...data
    }
    lastAnnouncementUpdate.value = Date.now()
    if (data.active) viewerActive.value = false
    sendEvent('setAnnouncement', data)
  }

  const changeConfig = (patch: Partial<ViewerConfig>) => {
    // Optimistic Update; el server valida y retransmite el valor final
    config.value = { ...config.value, ...patch }
    sendEvent('configChange', patch)
  }

  const setTranscriptionActive = (active: boolean) => {
    // Optimistic Update
    transcription.value.active = active
    if (active) {
      announcement.value.active = false
      viewerActive.value = false
    }
    sendEvent('setTranscriptionActive', active)
  }

  const setTranscriptionProducing = (producing: boolean) => {
    sendEvent('setTranscriptionProducing', producing)
  }

  const updateTranscription = (data: { final: string, interim: string }) => {
    sendEvent('transcriptionUpdate', data)
  }

  return {
    isConnected,
    connectionStatus,
    connectionId,
    viewerActive,
    activeLine,
    activeCantoId,
    activeIndex,
    activeSong,
    announcement,
    transcription,
    config,
    session,
    lastAnnouncementUpdate,
    historyRefreshVersion,
    connect,
    disconnect,
    sendLine,
    sendCanto,
    sendIndex,
    changeViewerState,
    setAnnouncement,
    changeConfig,
    setTranscriptionActive,
    setTranscriptionProducing,
    updateTranscription
  }
}
