import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent
} from "react";
import {
  deleteTrackFile,
  deleteRehearsalStemFile,
  getRehearsalStemFile,
  getRehearsalStemStorageKey,
  getTrackFile,
  deleteTriggerSoundFile,
  getTriggerSoundFile,
  restoreAudioBackupRecords,
  saveTriggerSoundFile,
  saveRehearsalStemFile,
  saveTrackFile
} from "./audioStorage";
import { createFullBackup, parseFullBackup } from "./fullBackup";
import {
  ControlledAudioPlayer,
  LiveAudioEngine,
  type AudioChannelMode,
  type RehearsalAudioLayer
} from "./liveAudio";
import TempoFinder from "./TempoFinder";
import {
  createProjectsBackup,
  loadAdminSession,
  loadProjects,
  parseProjectsBackup,
  saveAdminSession,
  saveProjects
} from "./storage";
import type { Project, RehearsalStem, Show, Song, TriggerSound } from "./types";

type ProjectForm = Pick<Project, "name" | "description">;
type SongForm = Omit<Song, "id">;
type ShowForm = Pick<Show, "title" | "date" | "notes">;
type SongMode = { type: "create" } | { type: "edit"; songId: string };
type ShowMode = { type: "create" } | { type: "edit"; showId: string };
type AppScreen = "dashboard" | "project" | "show" | "live" | "rehearsal" | "show-rehearsal";
type SongFilter = "all" | "click" | "track" | "triggers" | "silent";
type FullBackupImportMode = "merge" | "replace";
type WakeLockHandle = {
  released: boolean;
  release: () => Promise<void>;
  addEventListener: (type: "release", listener: () => void) => void;
};
type TriggerSoundPlaybackState = {
  isPlaying: boolean;
  isPaused: boolean;
  elapsed: number;
  duration: number;
  status: string;
  error: string;
};

const adminName = "Lautaro.MC";
const adminPassword = "LautaroMC2026!";
const defaultTrackVolume = 1;
const defaultClickVolume = 1;

const emptyRehearsalStem: RehearsalStem = {
  fileId: "",
  fileName: "",
  duration: 0,
  enabled: false,
  volume: defaultTrackVolume
};

const emptyProjectForm: ProjectForm = {
  name: "",
  description: ""
};

const emptySongForm: SongForm = {
  title: "",
  bpm: 120,
  timeSignatureNumerator: 4,
  timeSignatureDenominator: 4,
  countInBars: 1,
  notes: "",
  trackFileId: "",
  trackFileName: "",
  trackDuration: 0,
  trackEnabled: false,
  triggerSounds: [],
  clickEnabled: true,
  clickAccentEnabled: true,
  trackVolume: defaultTrackVolume,
  clickVolume: defaultClickVolume,
  rehearsalVoiceTrack: emptyRehearsalStem,
  rehearsalGuitarTrack: emptyRehearsalStem
};

const emptyShowForm: ShowForm = {
  title: "",
  date: "",
  notes: ""
};

const denominatorOptions = [2, 4, 8, 16];

function createId() {
  return window.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function clampInteger(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) {
    return min;
  }

  return Math.min(Math.max(Math.round(value), min), max);
}

function clampBpm(value: number) {
  if (!Number.isFinite(value)) {
    return 120;
  }

  const safeValue = Math.min(Math.max(value, 20), 300);
  return Math.round(safeValue * 100) / 100;
}

function clampVolume(value: number | null | undefined, fallback: number) {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.min(Math.max(Number(value), 0), 1);
}

function normalizeSongForm(form: SongForm): SongForm {
  const denominator = denominatorOptions.includes(form.timeSignatureDenominator)
    ? form.timeSignatureDenominator
    : 4;

  return {
    title: form.title.trim(),
    bpm: clampBpm(form.bpm),
    timeSignatureNumerator: clampInteger(form.timeSignatureNumerator, 1, 16),
    timeSignatureDenominator: denominator,
    countInBars: clampInteger(form.countInBars, 0, 8),
    notes: form.notes.trim(),
    trackFileId: form.trackFileId,
    trackFileName: form.trackFileName,
    trackDuration: form.trackDuration,
    trackEnabled: Boolean(form.trackEnabled && form.trackFileId),
    triggerSounds: form.triggerSounds.map((sound) => ({
      id: sound.id,
      fileName: sound.fileName,
      duration: sound.duration,
      volume: clampVolume(sound.volume, defaultTrackVolume)
    })),
    clickEnabled: form.clickEnabled,
    clickAccentEnabled: form.clickAccentEnabled,
    trackVolume: clampVolume(form.trackVolume, defaultTrackVolume),
    clickVolume: clampVolume(form.clickVolume, defaultClickVolume),
    rehearsalVoiceTrack: {
      ...form.rehearsalVoiceTrack,
      enabled: Boolean(form.rehearsalVoiceTrack.enabled && form.rehearsalVoiceTrack.fileId),
      volume: clampVolume(form.rehearsalVoiceTrack.volume, defaultTrackVolume)
    },
    rehearsalGuitarTrack: {
      ...form.rehearsalGuitarTrack,
      enabled: Boolean(form.rehearsalGuitarTrack.enabled && form.rehearsalGuitarTrack.fileId),
      volume: clampVolume(form.rehearsalGuitarTrack.volume, defaultTrackVolume)
    }
  };
}

function isAllowedAudioFile(file: File) {
  const allowedExtensions = [".mp3", ".wav", ".m4a", ".aac"];
  const lowerName = file.name.toLowerCase();
  const hasAllowedExtension = allowedExtensions.some((extension) => lowerName.endsWith(extension));

  return hasAllowedExtension && (file.type === "" || file.type.startsWith("audio/"));
}

async function getAudioDuration(file: File) {
  const context = new AudioContext();

  try {
    const buffer = await context.decodeAudioData(await file.arrayBuffer());
    return buffer.duration;
  } finally {
    await context.close();
  }
}

function formatDuration(seconds: number) {
  if (!seconds) {
    return "";
  }

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.round(seconds % 60)
    .toString()
    .padStart(2, "0");

  return `${minutes}:${remainingSeconds}`;
}

function formatFileSize(bytes: number) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function getSongTimelineDuration(song: Song, includeRehearsalTracks = false) {
  return Math.max(
    song.trackFileId ? song.trackDuration : 0,
    includeRehearsalTracks && song.rehearsalVoiceTrack.fileId
      ? song.rehearsalVoiceTrack.duration
      : 0,
    includeRehearsalTracks && song.rehearsalGuitarTrack.fileId
      ? song.rehearsalGuitarTrack.duration
      : 0
  );
}

function getCountInDuration(song: Song) {
  if (!hasClickActive(song)) {
    return 0;
  }

  return song.countInBars * song.timeSignatureNumerator * (60 / song.bpm);
}

function formatBpm(bpm: number) {
  return Number.isInteger(bpm) ? String(bpm) : bpm.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
}

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(new Date(value));
}

function hasTrackActive(song: Song) {
  return Boolean(song.trackEnabled && song.trackFileId);
}

function hasTriggerSounds(song: Song) {
  return song.triggerSounds.length > 0;
}

function hasRehearsalStemActive(stem: RehearsalStem) {
  return Boolean(stem.enabled && stem.fileId);
}

function hasRehearsalTracksActive(song: Song) {
  return (
    hasRehearsalStemActive(song.rehearsalVoiceTrack) ||
    hasRehearsalStemActive(song.rehearsalGuitarTrack)
  );
}

function hasAnyPlaybackActive(song: Song, includeRehearsalTracks: boolean) {
  return (
    hasClickActive(song) ||
    hasTrackActive(song) ||
    (includeRehearsalTracks && hasRehearsalTracksActive(song))
  );
}

function describeRehearsalTracks(song: Song) {
  const labels = [
    hasRehearsalStemActive(song.rehearsalVoiceTrack) ? "voz" : "",
    hasRehearsalStemActive(song.rehearsalGuitarTrack) ? "viola" : ""
  ].filter(Boolean);

  return labels.length ? ` + guía ${labels.join("/")}` : "";
}

function hasClickActive(song: Song) {
  return song.clickEnabled !== false;
}

function getTrackVolume(song: Song) {
  return clampVolume(song.trackVolume, defaultTrackVolume);
}

function getTriggerSoundVolume(sound: TriggerSound) {
  return clampVolume(sound.volume, defaultTrackVolume);
}

function getClickVolume(song: Song) {
  return clampVolume(song.clickVolume, defaultClickVolume);
}

function getActivePlaybackVolumes(song: Song) {
  return {
    trackVolume: hasTrackActive(song) ? getTrackVolume(song) : 0,
    clickVolume: hasClickActive(song) ? getClickVolume(song) : 0
  };
}

function formatVolumePercent(value: number) {
  return `${Math.round(clampVolume(value, 0) * 100)}%`;
}

function describePlayback(song: Song) {
  const trackActive = hasTrackActive(song);
  const clickActive = hasClickActive(song);

  if (trackActive && clickActive) {
    return "Pista + click";
  }

  if (trackActive) {
    return "Solo pista";
  }

  if (clickActive) {
    return "Solo click";
  }

  return "Audio apagado";
}

function describeTriggerSounds(song: Song) {
  if (song.triggerSounds.length === 0) {
    return "";
  }

  return ` · ${song.triggerSounds.length} disparable${song.triggerSounds.length === 1 ? "" : "s"}`;
}

function getShowSongLines(songs: Song[]) {
  if (songs.length === 0) {
    return ["Sin temas cargados."];
  }

  return songs.flatMap((song, index) => [
    `${index + 1}. ${song.title || "-"}`,
    `   BPM: ${formatBpm(song.bpm) || "-"}`,
    `   Compas: ${
      song.timeSignatureNumerator && song.timeSignatureDenominator
        ? `${song.timeSignatureNumerator}/${song.timeSignatureDenominator}`
        : "-"
    }`,
    `   Notas: ${song.notes || "-"}`,
    `   Sonidos disparables: ${
      song.triggerSounds.length > 0
        ? song.triggerSounds.map((sound) => sound.fileName || "-").join(", ")
        : "-"
    }`
  ]);
}

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  const tagName = target.tagName.toLowerCase();
  return (
    tagName === "input" ||
    tagName === "textarea" ||
    tagName === "select" ||
    tagName === "button" ||
    tagName === "a" ||
    target.isContentEditable
  );
}

function createTriggerSoundPlaybackState(sound?: TriggerSound): TriggerSoundPlaybackState {
  return {
    isPlaying: false,
    isPaused: false,
    elapsed: 0,
    duration: sound?.duration ?? 0,
    status: "Sonido listo.",
    error: ""
  };
}

function createTriggerSoundPlaybackStates(sounds: TriggerSound[]) {
  return sounds.reduce<Record<string, TriggerSoundPlaybackState>>((states, sound) => {
    states[sound.id] = createTriggerSoundPlaybackState(sound);
    return states;
  }, {});
}

function formatShowDate(value: string) {
  if (!value) {
    return "Sin fecha";
  }

  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "full"
  }).format(new Date(`${value}T12:00:00`));
}

export default function App() {
  const [isLoggedIn, setIsLoggedIn] = useState(() => loadAdminSession());
  const [loginName, setLoginName] = useState(adminName);
  const [loginPassword, setLoginPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [appScreen, setAppScreen] = useState<AppScreen>("dashboard");
  const [projects, setProjects] = useState<Project[]>(() => loadProjects());
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedShowId, setSelectedShowId] = useState<string | null>(null);
  const [newProjectForm, setNewProjectForm] = useState<ProjectForm>(emptyProjectForm);
  const [projectForm, setProjectForm] = useState<ProjectForm>(emptyProjectForm);
  const [isProjectEditorOpen, setIsProjectEditorOpen] = useState(false);
  const [songMode, setSongMode] = useState<SongMode>({ type: "create" });
  const [songForm, setSongForm] = useState<SongForm>(emptySongForm);
  const [isSongEditorOpen, setIsSongEditorOpen] = useState(false);
  const [songSearch, setSongSearch] = useState("");
  const [songFilter, setSongFilter] = useState<SongFilter>("all");
  const [showMode, setShowMode] = useState<ShowMode>({ type: "create" });
  const [showForm, setShowForm] = useState<ShowForm>(emptyShowForm);
  const [isShowCreatorOpen, setIsShowCreatorOpen] = useState(false);
  const [areShowsExpanded, setAreShowsExpanded] = useState(false);
  const [areSongsExpanded, setAreSongsExpanded] = useState(false);
  const [songToAddId, setSongToAddId] = useState("");
  const [trackError, setTrackError] = useState("");
  const [rehearsalStemError, setRehearsalStemError] = useState("");
  const [triggerSoundError, setTriggerSoundError] = useState("");
  const [liveSongId, setLiveSongId] = useState("");
  const [liveViewShowId, setLiveViewShowId] = useState<string | null>(null);
  const [channelMode, setChannelMode] = useState<AudioChannelMode>("normal");
  const [isLivePlaying, setIsLivePlaying] = useState(false);
  const [isLivePaused, setIsLivePaused] = useState(false);
  const [liveElapsed, setLiveElapsed] = useState(0);
  const [liveVisualBeat, setLiveVisualBeat] = useState(-1);
  const [liveDuration, setLiveDuration] = useState(0);
  const [isLiveTrackEnded, setIsLiveTrackEnded] = useState(false);
  const [triggerSoundStates, setTriggerSoundStates] = useState<
    Record<string, TriggerSoundPlaybackState>
  >({});
  const [selectedTriggerSoundId, setSelectedTriggerSoundId] = useState<string | null>(null);
  const [isLiveFullscreen, setIsLiveFullscreen] = useState(false);
  const [liveStatus, setLiveStatus] = useState("Listo para probar salida.");
  const [liveError, setLiveError] = useState("");
  const [backupStatus, setBackupStatus] = useState("");
  const [backupError, setBackupError] = useState("");
  const [isFullBackupBusy, setIsFullBackupBusy] = useState(false);
  const [fullBackupImportMode, setFullBackupImportMode] =
    useState<FullBackupImportMode>("merge");
  const [isStageLocked, setIsStageLocked] = useState(false);
  const [keepScreenAwake, setKeepScreenAwake] = useState(true);
  const [isWakeLockActive, setIsWakeLockActive] = useState(false);
  const [detectedBpm, setDetectedBpm] = useState<number | null>(null);
  const liveAudioRef = useRef<LiveAudioEngine | null>(null);
  const triggerAudioRefs = useRef<Record<string, ControlledAudioPlayer>>({});
  const liveStageRef = useRef<HTMLElement | null>(null);
  const activeSetlistItemRef = useRef<HTMLElement | null>(null);
  const activeRehearsalSongRef = useRef<HTMLButtonElement | null>(null);
  const wakeLockRef = useRef<WakeLockHandle | null>(null);
  const fullBackupInputRef = useRef<HTMLInputElement | null>(null);

  const selectedProject = useMemo(() => {
    return projects.find((project) => project.id === selectedProjectId) ?? projects[0] ?? null;
  }, [projects, selectedProjectId]);

  const selectedShow = useMemo(() => {
    if (!selectedProject) {
      return null;
    }

    return selectedProject.shows.find((show) => show.id === selectedShowId) ?? selectedProject.shows[0] ?? null;
  }, [selectedProject, selectedShowId]);

  useEffect(() => {
    if (!selectedProject) {
      return;
    }

    if (!selectedShowId || !selectedProject.shows.some((show) => show.id === selectedShowId)) {
      setSelectedShowId(selectedProject.shows[0]?.id ?? null);
    }
  }, [selectedProject?.shows, selectedShowId]);

  const selectedShowSongs = useMemo(() => {
    if (!selectedProject || !selectedShow) {
      return [];
    }

    return selectedShow.songIds
      .map((songId) => selectedProject.songs.find((song) => song.id === songId))
      .filter((song): song is Song => Boolean(song));
  }, [selectedProject, selectedShow]);

  const rehearsalSongs = useMemo(() => {
    return selectedProject?.songs ?? [];
  }, [selectedProject]);

  const visibleProjectSongs = useMemo(() => {
    if (!selectedProject) {
      return [];
    }

    const normalizedSearch = songSearch.trim().toLocaleLowerCase("es");

    return selectedProject.songs.filter((song) => {
      const matchesSearch =
        !normalizedSearch ||
        song.title.toLocaleLowerCase("es").includes(normalizedSearch) ||
        song.notes.toLocaleLowerCase("es").includes(normalizedSearch);
      const matchesFilter =
        songFilter === "all" ||
        (songFilter === "click" && hasClickActive(song)) ||
        (songFilter === "track" && hasTrackActive(song)) ||
        (songFilter === "triggers" && hasTriggerSounds(song)) ||
        (songFilter === "silent" && !hasClickActive(song) && !hasTrackActive(song));

      return matchesSearch && matchesFilter;
    });
  }, [selectedProject, songFilter, songSearch]);

  const activePlaybackSongs = appScreen === "rehearsal" ? rehearsalSongs : selectedShowSongs;
  const isPlaybackScreen =
    appScreen === "live" || appScreen === "rehearsal" || appScreen === "show-rehearsal";
  const isRehearsalPlayback = appScreen === "rehearsal" || appScreen === "show-rehearsal";

  const availableSongsForShow = useMemo(() => {
    if (!selectedProject || !selectedShow) {
      return [];
    }

    return selectedProject.songs.filter((song) => !selectedShow.songIds.includes(song.id));
  }, [selectedProject, selectedShow]);

  const liveSong = useMemo(() => {
    return activePlaybackSongs.find((song) => song.id === liveSongId) ?? activePlaybackSongs[0] ?? null;
  }, [activePlaybackSongs, liveSongId]);

  const liveSongIndex = useMemo(() => {
    return liveSong ? activePlaybackSongs.findIndex((song) => song.id === liveSong.id) : -1;
  }, [activePlaybackSongs, liveSong]);

  const nextLiveSong = useMemo(() => {
    return liveSongIndex >= 0 ? activePlaybackSongs[liveSongIndex + 1] ?? null : null;
  }, [activePlaybackSongs, liveSongIndex]);

  const liveStageState = isLivePlaying
    ? "PLAYING"
    : isLivePaused || liveStatus === "Detenido."
      ? "STOPPED"
      : "READY";

  const releaseStageWakeLock = useCallback(async () => {
    const wakeLock = wakeLockRef.current;
    wakeLockRef.current = null;

    if (wakeLock && !wakeLock.released) {
      await wakeLock.release();
    }

    setIsWakeLockActive(false);
  }, []);

  const requestStageWakeLock = useCallback(async () => {
    const wakeLockNavigator = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockHandle> };
    };

    if (!wakeLockNavigator.wakeLock || document.visibilityState !== "visible") {
      setIsWakeLockActive(false);
      return;
    }

    try {
      const wakeLock = await wakeLockNavigator.wakeLock.request("screen");
      wakeLockRef.current = wakeLock;
      setIsWakeLockActive(true);
      wakeLock.addEventListener("release", () => {
        wakeLockRef.current = null;
        setIsWakeLockActive(false);
      });
    } catch {
      setIsWakeLockActive(false);
    }
  }, []);

  useEffect(() => {
    saveProjects(projects);
  }, [projects]);

  useEffect(() => {
    if (!isSongEditorOpen) {
      return;
    }

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function handleModalKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        closeSongEditor();
      }
    }

    window.addEventListener("keydown", handleModalKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleModalKeyDown);
    };
  }, [isSongEditorOpen]);

  useEffect(() => {
    if (projects.length === 0) {
      setSelectedProjectId(null);
      return;
    }

    if (!selectedProjectId || !projects.some((project) => project.id === selectedProjectId)) {
      setSelectedProjectId(projects[0].id);
    }
  }, [projects, selectedProjectId]);

  useEffect(() => {
    if (!selectedProject) {
      setProjectForm(emptyProjectForm);
      setSelectedShowId(null);
      return;
    }

    setProjectForm({
      name: selectedProject.name,
      description: selectedProject.description
    });
    setSongMode({ type: "create" });
    setSongForm(emptySongForm);
    setTrackError("");
    setTriggerSoundError("");
    setLiveViewShowId((currentShowId) =>
      currentShowId && selectedProject.shows.some((show) => show.id === currentShowId)
        ? currentShowId
        : null
    );

    if (!selectedShowId || !selectedProject.shows.some((show) => show.id === selectedShowId)) {
      setSelectedShowId(selectedProject.shows[0]?.id ?? null);
    }
  }, [selectedProject?.id]);

  useEffect(() => {
    setSongToAddId(availableSongsForShow[0]?.id ?? "");
  }, [availableSongsForShow]);

  useEffect(() => {
    if (!liveSongId || !activePlaybackSongs.some((song) => song.id === liveSongId)) {
      setLiveSongId(activePlaybackSongs[0]?.id ?? "");
    }
  }, [activePlaybackSongs, liveSongId]);

  useEffect(() => {
    if (!isPlaybackScreen || !liveSong) {
      return;
    }

    const frameId = window.requestAnimationFrame(() => {
      const activeItem =
        appScreen === "rehearsal" ? activeRehearsalSongRef.current : activeSetlistItemRef.current;

      activeItem?.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: "smooth"
      });
    });

    return () => window.cancelAnimationFrame(frameId);
  }, [appScreen, isPlaybackScreen, liveSong?.id]);

  useEffect(() => {
    if (!liveAudioRef.current) {
      liveAudioRef.current = new LiveAudioEngine();
    }

    return () => {
      void liveAudioRef.current?.stop();
      void stopAllTriggerSounds();
    };
  }, []);

  useEffect(() => {
    function handleFullscreenChange() {
      setIsLiveFullscreen(Boolean(document.fullscreenElement));
    }

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  useEffect(() => {
    if (!isPlaybackScreen || !keepScreenAwake) {
      void releaseStageWakeLock();
      return;
    }

    void requestStageWakeLock();

    function handleVisibilityChange() {
      if (document.visibilityState === "visible") {
        void requestStageWakeLock();
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      void releaseStageWakeLock();
    };
  }, [isPlaybackScreen, keepScreenAwake, releaseStageWakeLock, requestStageWakeLock]);

  useEffect(() => {
    void liveAudioRef.current?.stop();
    void stopAllTriggerSounds();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setLiveElapsed(0);
    setLiveVisualBeat(-1);
    setLiveDuration(liveSong ? getSongTimelineDuration(liveSong, isRehearsalPlayback) : 0);
    setIsLiveTrackEnded(false);
    setTriggerSoundStates(createTriggerSoundPlaybackStates(liveSong?.triggerSounds ?? []));
    setSelectedTriggerSoundId(liveSong?.triggerSounds[0]?.id ?? null);
    setLiveStatus("Listo para probar salida.");
    setLiveError("");
  }, [liveSong?.id, isRehearsalPlayback]);

  useEffect(() => {
    if (!liveSong?.triggerSounds.length) {
      setSelectedTriggerSoundId(null);
      return;
    }

    setSelectedTriggerSoundId((currentSoundId) =>
      currentSoundId && liveSong.triggerSounds.some((sound) => sound.id === currentSoundId)
        ? currentSoundId
        : liveSong.triggerSounds[0].id
    );
  }, [liveSong]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (!isPlaybackScreen || !liveSong || isTypingTarget(event.target) || event.repeat) {
        return;
      }

      if (event.key === " ") {
        event.preventDefault();
        handlePlayPauseLiveSong();
        return;
      }

      if (event.key.toLowerCase() === "n") {
        event.preventDefault();
        void handleMoveLiveSong(1);
        return;
      }

      if (event.key.toLowerCase() === "p") {
        event.preventDefault();
        void handleMoveLiveSong(-1);
        return;
      }

      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        if (!liveSong.triggerSounds.length) {
          return;
        }

        event.preventDefault();
        moveSelectedTriggerSound(event.key === "ArrowRight" ? 1 : -1);
        return;
      }

      if (event.key === "Enter" && selectedTriggerSoundId) {
        const selectedSound = liveSong.triggerSounds.find((sound) => sound.id === selectedTriggerSoundId);

        if (selectedSound) {
          event.preventDefault();
          handlePlayPauseTriggerSound(selectedSound);
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isPlaybackScreen, liveSong, selectedTriggerSoundId, isLivePlaying, isLivePaused, liveSongIndex]);

  useEffect(() => {
    if (!isPlaybackScreen || !liveSong) {
      return;
    }

    const timer = window.setInterval(() => {
      const engine = liveAudioRef.current;
      const engineTrackDuration = engine?.getTrackDuration() ?? 0;
      const trackDuration =
        engineTrackDuration || getSongTimelineDuration(liveSong, isRehearsalPlayback);
      const trackEnded = Boolean(engine?.isTrackEnded());

      setLiveElapsed(trackDuration ? engine?.getTrackPosition() ?? 0 : engine?.getPosition() ?? 0);
      setLiveDuration(trackDuration);
      setIsLiveTrackEnded(trackEnded);
      setTriggerSoundStates((currentStates) => {
        const nextStates = { ...currentStates };

        liveSong.triggerSounds.forEach((sound) => {
          const player = triggerAudioRefs.current[sound.id];
          const currentState = nextStates[sound.id] ?? createTriggerSoundPlaybackState(sound);
          const duration = player?.getDuration() || sound.duration || currentState.duration;
          const ended = Boolean(player?.isEnded());

          nextStates[sound.id] = {
            ...currentState,
            isPlaying: ended ? false : currentState.isPlaying,
            isPaused: ended ? false : currentState.isPaused,
            elapsed: duration ? player?.getPosition() ?? currentState.elapsed : currentState.elapsed,
            duration,
            status:
              ended && (currentState.isPlaying || currentState.isPaused)
                ? "Sonido finalizado."
                : currentState.status
          };
        });

        return nextStates;
      });

      if (trackEnded && isLivePlaying) {
        setLiveStatus((currentStatus) =>
          currentStatus.startsWith("Track finalizado")
            ? currentStatus
            : hasClickActive(liveSong)
              ? "Track finalizado. Click libre activo."
              : "Track finalizado."
        );
      }

    }, 200);

    return () => window.clearInterval(timer);
  }, [isLivePlaying, isPlaybackScreen, isRehearsalPlayback, liveSong]);

  useEffect(() => {
    if (!isPlaybackScreen || !liveSong || !isLivePlaying) {
      setLiveVisualBeat(-1);
      return;
    }

    const beatDuration = 60 / liveSong.bpm;
    let frameId = 0;

    function updateVisualBeat() {
      const audiblePosition = liveAudioRef.current?.getAudiblePosition() ?? null;
      const nextBeat =
        audiblePosition === null
          ? -1
          : Math.floor(audiblePosition / beatDuration) % liveSong.timeSignatureNumerator;

      setLiveVisualBeat((currentBeat) => (currentBeat === nextBeat ? currentBeat : nextBeat));
      frameId = window.requestAnimationFrame(updateVisualBeat);
    }

    frameId = window.requestAnimationFrame(updateVisualBeat);
    return () => window.cancelAnimationFrame(frameId);
  }, [isLivePlaying, isPlaybackScreen, liveSong?.bpm, liveSong?.id, liveSong?.timeSignatureNumerator]);

  function updateProject(projectId: string, updater: (project: Project) => Project) {
    setProjects((currentProjects) =>
      currentProjects.map((project) =>
        project.id === projectId
          ? {
              ...updater(project),
              updatedAt: new Date().toISOString()
            }
          : project
      )
    );
  }

  function getTriggerSoundState(sound: TriggerSound) {
    return triggerSoundStates[sound.id] ?? createTriggerSoundPlaybackState(sound);
  }

  function updateTriggerSoundState(
    soundId: string,
    updater: (state: TriggerSoundPlaybackState) => TriggerSoundPlaybackState
  ) {
    setTriggerSoundStates((currentStates) => ({
      ...currentStates,
      [soundId]: updater(currentStates[soundId] ?? createTriggerSoundPlaybackState())
    }));
  }

  function getTriggerAudioPlayer(soundId: string) {
    if (!triggerAudioRefs.current[soundId]) {
      triggerAudioRefs.current[soundId] = new ControlledAudioPlayer();
    }

    return triggerAudioRefs.current[soundId];
  }

  async function stopAllTriggerSounds() {
    await Promise.all(Object.values(triggerAudioRefs.current).map((player) => player.stop()));
    triggerAudioRefs.current = {};
  }

  function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (loginName.trim() === adminName && loginPassword === adminPassword) {
      setIsLoggedIn(true);
      saveAdminSession(true);
      setLoginError("");
      setLoginPassword("");
      return;
    }

    setLoginError("Usuario o contraseña incorrectos.");
  }

  function handleLogout() {
    setIsLoggedIn(false);
    setAppScreen("dashboard");
    saveAdminSession(false);
  }

  function handleOpenProject(projectId: string) {
    setSelectedProjectId(projectId);
    setSelectedShowId(null);
    setIsProjectEditorOpen(false);
    setIsShowCreatorOpen(false);
    setIsSongEditorOpen(false);
    setSongMode({ type: "create" });
    setSongForm(emptySongForm);
    setTrackError("");
    setRehearsalStemError("");
    setTriggerSoundError("");
    setAppScreen("project");
  }

  async function handleBackToDashboard() {
    await liveAudioRef.current?.stop();
    await stopAllTriggerSounds();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setAppScreen("dashboard");
  }

  async function handleBackToProject() {
    await liveAudioRef.current?.stop();
    await stopAllTriggerSounds();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setAppScreen("project");
  }

  function handleExportBackup() {
    const backup = createProjectsBackup(projects);
    const backupJson = JSON.stringify(backup, null, 2);
    const blob = new Blob([backupJson], { type: "application/json" });
    const link = document.createElement("a");
    const date = new Date().toISOString().slice(0, 10);

    link.href = URL.createObjectURL(blob);
    link.download = `metronomo-live-backup-${date}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
    setBackupError("");
    setBackupStatus("Backup exportado. No incluye archivos de audio.");
  }

  async function handleExportFullBackup() {
    setIsFullBackupBusy(true);
    setBackupError("");
    setBackupStatus("Preparando backup completo...");

    try {
      const backup = await createFullBackup(projects);
      const link = document.createElement("a");
      const date = new Date().toISOString().slice(0, 10);
      const url = URL.createObjectURL(backup.blob);

      link.href = url;
      link.download = `metronomo-live-completo-${date}.mlive`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setBackupStatus(
        `Backup completo exportado: ${projects.length} proyectos, ${backup.audioCount} audios, ${formatFileSize(backup.audioBytes)}.`
      );
    } catch {
      setBackupError("No se pudo crear el backup completo. Los datos originales siguen intactos.");
      setBackupStatus("");
    } finally {
      setIsFullBackupBusy(false);
    }
  }

  async function handleImportFullBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file) {
      return;
    }

    if (!file.name.toLowerCase().endsWith(".mlive")) {
      setBackupError("Elegí un archivo .mlive creado por el backup completo.");
      setBackupStatus("");
      return;
    }

    setIsFullBackupBusy(true);
    setBackupError("");
    setBackupStatus("Revisando backup completo...");

    try {
      const backup = await parseFullBackup(file);
      const isMerge = fullBackupImportMode === "merge";
      const confirmed = window.confirm(
        isMerge
          ? `Combinar ${backup.projects.length} proyectos y ${backup.audioFiles.length} audios con este dispositivo? Los proyectos existentes no se reemplazan.`
          : `Reemplazar la lista de proyectos con ${backup.projects.length} proyectos y restaurar ${backup.audioFiles.length} audios?`
      );

      if (!confirmed) {
        setBackupStatus("");
        return;
      }

      const existingIds = new Set(projects.map((project) => project.id));
      const projectsToImport = isMerge
        ? backup.projects.filter((project) => !existingIds.has(project.id))
        : backup.projects;
      const importedProjectIds = new Set(projectsToImport.map((project) => project.id));
      const audioFilesToImport = isMerge
        ? backup.audioFiles.filter((record) => importedProjectIds.has(record.projectId))
        : backup.audioFiles;
      const nextProjects = isMerge ? [...projects, ...projectsToImport] : backup.projects;

      await restoreAudioBackupRecords(audioFilesToImport);
      setProjects(nextProjects);
      saveProjects(nextProjects);
      setSelectedProjectId(nextProjects[0]?.id ?? null);
      setSelectedShowId(nextProjects[0]?.shows[0]?.id ?? null);
      setBackupStatus(
        isMerge
          ? `Backup combinado: ${projectsToImport.length} proyectos nuevos y ${audioFilesToImport.length} audios restaurados.`
          : `Backup restaurado: ${nextProjects.length} proyectos y ${audioFilesToImport.length} audios.`
      );
    } catch {
      setBackupError("No se pudo leer o restaurar ese backup completo.");
      setBackupStatus("");
    } finally {
      setIsFullBackupBusy(false);
    }
  }

  async function handleImportBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file) {
      return;
    }

    if (!file.name.toLowerCase().endsWith(".json")) {
      setBackupError("Elegí un archivo JSON exportado desde esta app.");
      setBackupStatus("");
      return;
    }

    const confirmed = window.confirm(
      "Importar este backup reemplaza los proyectos de este dispositivo. Las pistas de audio no se importan. Continuar?"
    );

    if (!confirmed) {
      return;
    }

    try {
      const importedProjects = parseProjectsBackup(await file.text());

      if (importedProjects.length === 0) {
        setBackupError("El backup no tiene proyectos para importar.");
        setBackupStatus("");
        return;
      }

      setProjects(importedProjects);
      saveProjects(importedProjects);
      setSelectedProjectId(importedProjects[0]?.id ?? null);
      setSelectedShowId(importedProjects[0]?.shows[0]?.id ?? null);
      setBackupError("");
      setBackupStatus("Backup importado. Las pistas de audio quedan vacias en este dispositivo.");
    } catch {
      setBackupError("No se pudo importar el backup. Revisá que sea un JSON válido.");
      setBackupStatus("");
    }
  }

  function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const name = newProjectForm.name.trim();
    const description = newProjectForm.description.trim();

    if (!name) {
      return;
    }

    const now = new Date().toISOString();
    const project: Project = {
      id: createId(),
      name,
      description,
      songs: [],
      shows: [],
      createdAt: now,
      updatedAt: now
    };

    setProjects((currentProjects) => [project, ...currentProjects]);
    setSelectedProjectId(project.id);
    setAppScreen("project");
    setNewProjectForm(emptyProjectForm);
  }

  function handleSaveProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selectedProject) {
      return;
    }

    const name = projectForm.name.trim();

    if (!name) {
      return;
    }

    updateProject(selectedProject.id, (project) => ({
      ...project,
      name,
      description: projectForm.description.trim()
    }));
    setIsProjectEditorOpen(false);
  }

  function handleDeleteProject() {
    if (!selectedProject) {
      return;
    }

    const confirmed = window.confirm(`Borrar el proyecto "${selectedProject.name}"?`);

    if (!confirmed) {
      return;
    }

    setProjects((currentProjects) =>
      currentProjects.filter((project) => project.id !== selectedProject.id)
    );
  }

  function handleSongSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selectedProject) {
      return;
    }

    const cleanSong = normalizeSongForm(songForm);

    if (!cleanSong.title) {
      return;
    }

    if (songMode.type === "edit") {
      updateProject(selectedProject.id, (project) => ({
        ...project,
        songs: project.songs.map((song) =>
          song.id === songMode.songId ? { ...song, ...cleanSong } : song
        )
      }));
    } else {
      updateProject(selectedProject.id, (project) => ({
        ...project,
        songs: [
          ...project.songs,
          {
            id: createId(),
            ...cleanSong
          }
        ]
      }));
    }

    setSongMode({ type: "create" });
    setSongForm(emptySongForm);
    setIsSongEditorOpen(false);
  }

  async function handleEditSong(song: Song) {
    if (isPlaybackScreen) {
      await liveAudioRef.current?.stop();
      await stopAllTriggerSounds();
      setIsLivePlaying(false);
      setIsLivePaused(false);
      setLiveElapsed(0);
      setLiveVisualBeat(-1);
      setLiveStatus("Edición abierta. Reproducí nuevamente al guardar.");
    }

    setSongMode({ type: "edit", songId: song.id });
    setIsSongEditorOpen(true);
    setSongForm({
      title: song.title,
      bpm: song.bpm,
      timeSignatureNumerator: song.timeSignatureNumerator,
      timeSignatureDenominator: song.timeSignatureDenominator,
      countInBars: song.countInBars,
      notes: song.notes,
      trackFileId: song.trackFileId,
      trackFileName: song.trackFileName,
      trackDuration: song.trackDuration,
      trackEnabled: song.trackEnabled,
      triggerSounds: song.triggerSounds,
      clickEnabled: song.clickEnabled,
      clickAccentEnabled: song.clickAccentEnabled,
      trackVolume: getTrackVolume(song),
      clickVolume: getClickVolume(song),
      rehearsalVoiceTrack: song.rehearsalVoiceTrack,
      rehearsalGuitarTrack: song.rehearsalGuitarTrack
    });
    setTrackError("");
    setRehearsalStemError("");
    setTriggerSoundError("");
  }

  async function handleDeleteSong(songId: string) {
    if (!selectedProject) {
      return;
    }

    const song = selectedProject.songs.find((currentSong) => currentSong.id === songId);
    const confirmed = window.confirm(`Borrar la canción "${song?.title ?? ""}"?`);

    if (!confirmed) {
      return;
    }

    await Promise.allSettled([
      deleteTrackFile(songId),
      deleteRehearsalStemFile(songId, "voice"),
      deleteRehearsalStemFile(songId, "guitar"),
      ...(song?.triggerSounds ?? []).map((sound) => deleteTriggerSoundFile(sound.id))
    ]);

    updateProject(selectedProject.id, (project) => ({
      ...project,
      songs: project.songs.filter((currentSong) => currentSong.id !== songId),
      shows: project.shows.map((show) => ({
        ...show,
        songIds: show.songIds.filter((currentSongId) => currentSongId !== songId),
        updatedAt: new Date().toISOString()
      }))
    }));

    if (songMode.type === "edit" && songMode.songId === songId) {
      setSongMode({ type: "create" });
      setSongForm(emptySongForm);
      setIsSongEditorOpen(false);
    }
  }

  function updateSong(songId: string, updater: (song: Song) => Song) {
    if (!selectedProject) {
      return;
    }

    updateProject(selectedProject.id, (project) => ({
      ...project,
      songs: project.songs.map((song) => (song.id === songId ? updater(song) : song))
    }));
  }

  function applyLiveSongVolumes(song: Song) {
    const volumes = getActivePlaybackVolumes(song);
    liveAudioRef.current?.setVolumes(volumes.trackVolume, volumes.clickVolume);
  }

  async function handleTrackFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file || songMode.type !== "edit") {
      return;
    }

    if (!isAllowedAudioFile(file)) {
      setTrackError("Formato no permitido. Usá mp3, wav, m4a o aac.");
      return;
    }

    try {
      setTrackError("");
      const duration = await getAudioDuration(file);
      await saveTrackFile(songMode.songId, file);
      const nextTrackData = {
        trackFileId: songMode.songId,
        trackFileName: file.name,
        trackDuration: duration,
        trackEnabled: true
      };

      setSongForm((current) => ({
        ...current,
        ...nextTrackData
      }));
      updateSong(songMode.songId, (song) => ({
        ...song,
        ...nextTrackData
      }));
    } catch {
      setTrackError("No se pudo cargar esa pista. La canción puede seguir solo con click.");
    }
  }

  async function handleDeleteTrack() {
    if (songMode.type !== "edit" || !songForm.trackFileId) {
      return;
    }

    const confirmed = window.confirm(`Eliminar la pista "${songForm.trackFileName}"?`);

    if (!confirmed) {
      return;
    }

    try {
      await deleteTrackFile(songMode.songId);
      const emptyTrackData = {
        trackFileId: "",
        trackFileName: "",
        trackDuration: 0,
        trackEnabled: false
      };

      setSongForm((current) => ({
        ...current,
        ...emptyTrackData
      }));
      updateSong(songMode.songId, (song) => ({
        ...song,
        ...emptyTrackData
      }));
      setTrackError("");
    } catch {
      setTrackError("No se pudo eliminar la pista.");
    }
  }

  async function handleRehearsalStemFileChange(
    event: ChangeEvent<HTMLInputElement>,
    kind: "voice" | "guitar"
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file || songMode.type !== "edit") {
      return;
    }

    if (!isAllowedAudioFile(file)) {
      setRehearsalStemError("Formato no permitido. Usá mp3, wav, m4a o aac.");
      return;
    }

    try {
      setRehearsalStemError("");
      const duration = await getAudioDuration(file);
      await saveRehearsalStemFile(songMode.songId, kind, file);
      const field = kind === "voice" ? "rehearsalVoiceTrack" : "rehearsalGuitarTrack";
      const currentStem = songForm[field];
      const nextStem: RehearsalStem = {
        fileId: getRehearsalStemStorageKey(songMode.songId, kind),
        fileName: file.name,
        duration,
        enabled: true,
        volume: currentStem.volume
      };

      setSongForm((current) => ({ ...current, [field]: nextStem }));
      updateSong(songMode.songId, (song) => ({ ...song, [field]: nextStem }));
    } catch {
      setRehearsalStemError("No se pudo cargar esa pista de ensayo.");
    }
  }

  async function handleDeleteRehearsalStem(kind: "voice" | "guitar") {
    if (songMode.type !== "edit") {
      return;
    }

    const field = kind === "voice" ? "rehearsalVoiceTrack" : "rehearsalGuitarTrack";
    const stem = songForm[field];
    const label = kind === "voice" ? "voz guía" : "viola base";

    if (!stem.fileId || !window.confirm(`Eliminar la pista de ${label} "${stem.fileName}"?`)) {
      return;
    }

    try {
      await deleteRehearsalStemFile(songMode.songId, kind);
      const nextStem = { ...emptyRehearsalStem };
      setSongForm((current) => ({ ...current, [field]: nextStem }));
      updateSong(songMode.songId, (song) => ({ ...song, [field]: nextStem }));
      setRehearsalStemError("");
    } catch {
      setRehearsalStemError(`No se pudo eliminar la pista de ${label}.`);
    }
  }

  function handleRehearsalStemSwitch(
    songId: string,
    kind: "voice" | "guitar",
    enabled: boolean
  ) {
    const field = kind === "voice" ? "rehearsalVoiceTrack" : "rehearsalGuitarTrack";
    const song = selectedProject?.songs.find((candidate) => candidate.id === songId);

    if (!song || (enabled && !song[field].fileId)) {
      return;
    }

    const nextSong: Song = {
      ...song,
      [field]: { ...song[field], enabled }
    };

    if (!hasAnyPlaybackActive(nextSong, true)) {
      setLiveError("El ensayo necesita al menos una salida activa.");
      return;
    }

    setLiveError("");
    updateSong(songId, () => nextSong);

    if (liveSong?.id === songId && isRehearsalPlayback) {
      liveAudioRef.current?.setRehearsalLayerEnabled(kind, enabled, song[field].volume);
      setLiveStatus(
        isLivePlaying
          ? `${describePlayback(nextSong)}${describeRehearsalTracks(nextSong)} en reproducción.`
          : isLivePaused
            ? "Pausado."
            : "Listo para probar salida."
      );
    }
  }

  function handleRehearsalStemVolumeChange(
    songId: string,
    kind: "voice" | "guitar",
    value: number
  ) {
    const field = kind === "voice" ? "rehearsalVoiceTrack" : "rehearsalGuitarTrack";
    const nextValue = clampVolume(value, defaultTrackVolume);

    updateSong(songId, (song) => ({
      ...song,
      [field]: { ...song[field], volume: nextValue }
    }));

    if (liveSong?.id === songId && isRehearsalPlayback && liveSong[field].enabled) {
      liveAudioRef.current?.setRehearsalLayerVolume(kind, nextValue);
    }
  }

  async function handleTriggerSoundFileChange(
    event: ChangeEvent<HTMLInputElement>,
    triggerSoundId?: string
  ) {
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file || songMode.type !== "edit") {
      return;
    }

    if (!isAllowedAudioFile(file)) {
      setTriggerSoundError("Formato no permitido. Usá mp3, wav, m4a o aac.");
      return;
    }

    try {
      setTriggerSoundError("");
      const duration = await getAudioDuration(file);
      const soundId = triggerSoundId ?? createId();
      await saveTriggerSoundFile(soundId, file);

      setSongForm((current) => {
        const existingSound = current.triggerSounds.find((sound) => sound.id === soundId);
        const nextSound: TriggerSound = {
          id: soundId,
          fileName: file.name,
          duration,
          volume: existingSound?.volume ?? defaultTrackVolume
        };

        return {
          ...current,
          triggerSounds: existingSound
            ? current.triggerSounds.map((sound) => (sound.id === soundId ? nextSound : sound))
            : [...current.triggerSounds, nextSound]
        };
      });
      updateSong(songMode.songId, (song) => {
        const existingSound = song.triggerSounds.find((sound) => sound.id === soundId);
        const nextSound: TriggerSound = {
          id: soundId,
          fileName: file.name,
          duration,
          volume: existingSound?.volume ?? defaultTrackVolume
        };

        return {
          ...song,
          triggerSounds: existingSound
            ? song.triggerSounds.map((sound) => (sound.id === soundId ? nextSound : sound))
            : [...song.triggerSounds, nextSound]
        };
      });
    } catch {
      setTriggerSoundError("No se pudo cargar ese sonido disparable.");
    }
  }

  async function handleDeleteTriggerSound(triggerSound: TriggerSound) {
    if (songMode.type !== "edit") {
      return;
    }

    const confirmed = window.confirm(`Eliminar el sonido disparable "${triggerSound.fileName}"?`);

    if (!confirmed) {
      return;
    }

    try {
      await deleteTriggerSoundFile(triggerSound.id);
      setSongForm((current) => ({
        ...current,
        triggerSounds: current.triggerSounds.filter((sound) => sound.id !== triggerSound.id)
      }));
      updateSong(songMode.songId, (song) => ({
        ...song,
        triggerSounds: song.triggerSounds.filter((sound) => sound.id !== triggerSound.id)
      }));
      setTriggerSoundError("");
    } catch {
      setTriggerSoundError("No se pudo eliminar ese sonido disparable.");
    }
  }

  function handleSongVolumeChange(
    songId: string,
    field: "trackVolume" | "clickVolume",
    value: number
  ) {
    const nextValue = clampVolume(
      value,
      field === "trackVolume" ? defaultTrackVolume : defaultClickVolume
    );
    const nextLiveSong = liveSong?.id === songId ? { ...liveSong, [field]: nextValue } : null;

    updateSong(songId, (song) => ({
      ...song,
      [field]: nextValue
    }));

    if (nextLiveSong) {
      applyLiveSongVolumes(nextLiveSong);
    }
  }

  function handleTriggerSoundVolumeChange(songId: string, triggerSoundId: string, value: number) {
    const nextValue = clampVolume(value, defaultTrackVolume);

    updateSong(songId, (song) => ({
      ...song,
      triggerSounds: song.triggerSounds.map((sound) =>
        sound.id === triggerSoundId ? { ...sound, volume: nextValue } : sound
      )
    }));

    if (liveSong?.id === songId) {
      triggerAudioRefs.current[triggerSoundId]?.setVolume(nextValue);
    }
  }

  function handleSongSwitchChange(
    songId: string,
    field: "trackEnabled" | "clickEnabled",
    value: boolean
  ) {
    updateSong(songId, (song) => ({
      ...song,
      [field]: field === "trackEnabled" ? Boolean(value && song.trackFileId) : value
    }));

    if (liveSong?.id === songId) {
      const nextSong = {
        ...liveSong,
        [field]: field === "trackEnabled" ? Boolean(value && liveSong.trackFileId) : value
      };

      applyLiveSongVolumes(nextSong);
    }
  }

  function handleOpenLiveView(show: Show) {
    if (show.songIds.length === 0) {
      setLiveError("No se puede entrar al Modo Live con un show sin canciones.");
      return;
    }

    setSelectedShowId(show.id);
    setLiveViewShowId(show.id);
    const firstSongId = show.songIds[0] ?? "";

    if (firstSongId) {
      setLiveSongId(firstSongId);
    }

    const firstSong = selectedProject?.songs.find((song) => song.id === firstSongId);

    setTriggerSoundError("");
    setTriggerSoundStates(createTriggerSoundPlaybackStates(firstSong?.triggerSounds ?? []));
    setIsStageLocked(true);
    setKeepScreenAwake(true);
    setAppScreen("live");
  }

  function handleOpenShowRehearsal(show: Show) {
    if (show.songIds.length === 0) {
      setLiveError("Agregá temas al show antes de ensayarlo.");
      return;
    }

    setSelectedShowId(show.id);
    setLiveViewShowId(show.id);
    const firstSongId = show.songIds[0] ?? "";
    const firstSong = selectedProject?.songs.find((song) => song.id === firstSongId);

    setLiveSongId(firstSongId);
    setLiveElapsed(0);
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setIsLiveTrackEnded(false);
    setLiveStatus("Listo para ensayar el show.");
    setLiveError("");
    setTriggerSoundError("");
    setTriggerSoundStates(createTriggerSoundPlaybackStates(firstSong?.triggerSounds ?? []));
    setIsStageLocked(false);
    setKeepScreenAwake(true);
    setAppScreen("show-rehearsal");
  }

  function handleOpenRehearsalView() {
    if (!selectedProject) {
      return;
    }

    if (rehearsalSongs.length === 0) {
      setLiveError("Este proyecto no tiene temas disponibles para ensayo.");
      return;
    }

    setLiveSongId(rehearsalSongs[0].id);
    setLiveElapsed(0);
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setIsLiveTrackEnded(false);
    setLiveStatus("Listo para ensayar.");
    setLiveError("");
    setTriggerSoundError("");
    setTriggerSoundStates(createTriggerSoundPlaybackStates(rehearsalSongs[0]?.triggerSounds ?? []));
    setIsStageLocked(false);
    setKeepScreenAwake(true);
    setAppScreen("rehearsal");
  }

  async function handleCloseLiveView() {
    await liveAudioRef.current?.stop();
    await stopAllTriggerSounds();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setIsLiveTrackEnded(false);
    setLiveViewShowId(null);
    setAppScreen(appScreen === "rehearsal" ? "project" : "show");
  }

  async function handleSelectLiveSong(songId: string) {
    await liveAudioRef.current?.stop();
    await stopAllTriggerSounds();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setLiveSongId(songId);
    setLiveElapsed(0);
    setIsLiveTrackEnded(false);
    setLiveStatus("Listo para probar salida.");
    setTriggerSoundError("");
    setLiveError("");
  }

  async function handleMoveLiveSong(direction: -1 | 1) {
    if (liveSongIndex < 0) {
      return;
    }

    const nextSong = activePlaybackSongs[liveSongIndex + direction];

    if (nextSong) {
      await handleSelectLiveSong(nextSong.id);
    }
  }

  async function handleStartLiveSong() {
    if (!liveSong || !liveAudioRef.current) {
      return;
    }

    if (!hasAnyPlaybackActive(liveSong, isRehearsalPlayback)) {
      setLiveError(
        isRehearsalPlayback
          ? "Activá pista, click, voz guía o viola base para iniciar."
          : "Activá pista o click para iniciar."
      );
      setLiveStatus("Audio apagado.");
      return;
    }

    setLiveError("");
    setLiveStatus("Preparando audio...");

    let trackFile: File | null = null;
    const rehearsalLayers: RehearsalAudioLayer[] = [];

    if (liveSong.trackFileId) {
      try {
        trackFile = await getTrackFile(liveSong.id);

        if (!trackFile && hasTrackActive(liveSong)) {
          setLiveError("No se encontró la pista guardada. Sale solo click.");
        }
      } catch {
        setLiveError("No se pudo leer la pista. Sale solo click.");
      }
    }

    if (isRehearsalPlayback) {
      const rehearsalStemEntries = [
        { id: "voice" as const, stem: liveSong.rehearsalVoiceTrack, label: "voz guía" },
        { id: "guitar" as const, stem: liveSong.rehearsalGuitarTrack, label: "viola base" }
      ];

      for (const { id, stem, label } of rehearsalStemEntries) {
        if (!stem.fileId) {
          continue;
        }

        try {
          const file = await getRehearsalStemFile(liveSong.id, id);

          if (file) {
            rehearsalLayers.push({ id, file, enabled: stem.enabled, volume: stem.volume });
          } else if (stem.enabled) {
            setLiveError(`No se encontró la pista de ${label}.`);
          }
        } catch {
          if (stem.enabled) {
            setLiveError(`No se pudo leer la pista de ${label}.`);
          }
        }
      }
    }

    try {
      const startOffset =
        getSongTimelineDuration(liveSong, isRehearsalPlayback) && liveElapsed > 0
          ? getCountInDuration(liveSong) + liveElapsed
          : liveElapsed;

      await liveAudioRef.current.start({
        song: liveSong,
        trackFile,
        rehearsalLayers,
        channelMode,
        offsetSeconds: startOffset
      });
      setIsLivePlaying(true);
      setIsLivePaused(false);
      setIsLiveTrackEnded(false);
      setLiveStatus(
        `${describePlayback(liveSong)}${isRehearsalPlayback ? describeRehearsalTracks(liveSong) : ""} en reproducción.`
      );
    } catch {
      const canPlayWithoutMainTrack =
        hasClickActive(liveSong) ||
        (isRehearsalPlayback &&
          rehearsalLayers.some((layer) => layer.enabled));

      if (!canPlayWithoutMainTrack) {
        setIsLivePlaying(false);
        setLiveError(
          isRehearsalPlayback
            ? "La pista principal falló y no hay otra capa activa disponible."
            : "La pista falló y el click está apagado."
        );
        setLiveStatus("No hay audio para reproducir.");
        return;
      }

      try {
        await liveAudioRef.current.start({
          song: {
            ...liveSong,
            trackEnabled: false
          },
          trackFile: null,
          rehearsalLayers,
          channelMode,
          offsetSeconds:
            getSongTimelineDuration(liveSong, isRehearsalPlayback) && liveElapsed > 0
              ? getCountInDuration(liveSong) + liveElapsed
              : liveElapsed
        });
        setIsLivePlaying(true);
        setIsLivePaused(false);
        setIsLiveTrackEnded(false);
        setLiveError("La pista principal falló. Se inició con las otras capas disponibles.");
        setLiveStatus(
          `${hasClickActive(liveSong) ? "Click" : "Ensayo"}${
            isRehearsalPlayback ? describeRehearsalTracks(liveSong) : ""
          } en reproducción.`
        );
      } catch {
        setIsLivePlaying(false);
        setLiveError("No se pudo iniciar el audio.");
        setLiveStatus("Revisá permisos de audio del navegador.");
      }
    }
  }

  async function handleStopLiveSong() {
    await liveAudioRef.current?.stop();
    setIsLivePlaying(false);
    setIsLivePaused(false);
    setLiveElapsed(0);
    setLiveVisualBeat(-1);
    setIsLiveTrackEnded(false);
    setLiveStatus("Detenido.");
  }

  function handlePauseLiveSong() {
    const engine = liveAudioRef.current;

    engine?.pause();
    setLiveElapsed(liveDuration ? engine?.getTrackPosition() ?? liveElapsed : engine?.getPosition() ?? liveElapsed);
    setIsLivePlaying(false);
    setIsLivePaused(true);
    setLiveStatus("Pausado.");
  }

  function handleResumeLiveSong() {
    liveAudioRef.current?.resume();
    setIsLivePlaying(true);
    setIsLivePaused(false);
    setLiveStatus(
      `${liveSong ? describePlayback(liveSong) : "Audio"}${
        liveSong && isRehearsalPlayback ? describeRehearsalTracks(liveSong) : ""
      } en reproducción.`
    );
  }

  function handlePlayPauseLiveSong() {
    if (isLivePlaying) {
      handlePauseLiveSong();
      return;
    }

    if (isLivePaused) {
      handleResumeLiveSong();
      return;
    }

    void handleStartLiveSong();
  }

  async function handleStartTriggerSound(sound: TriggerSound) {
    if (!liveSong) {
      return;
    }

    updateTriggerSoundState(sound.id, (state) => ({
      ...state,
      error: "",
      status: "Preparando sonido..."
    }));

    try {
      const triggerFile = await getTriggerSoundFile(sound.id);

      if (!triggerFile) {
        updateTriggerSoundState(sound.id, (state) => ({
          ...state,
          error: "No se encontró el audio guardado.",
          status: "Sonido no disponible."
        }));
        return;
      }

      const player = getTriggerAudioPlayer(sound.id);
      const currentState = getTriggerSoundState(sound);
      const duration = sound.duration;
      const startOffset =
        currentState.elapsed > 0 && currentState.elapsed < duration ? currentState.elapsed : 0;

      await player.start({
        file: triggerFile,
        channelMode,
        volume: getTriggerSoundVolume(sound),
        offsetSeconds: startOffset
      });
      updateTriggerSoundState(sound.id, (state) => ({
        ...state,
        isPlaying: true,
        isPaused: false,
        duration,
        error: "",
        status: "Sonido en reproducción."
      }));
    } catch {
      updateTriggerSoundState(sound.id, (state) => ({
        ...state,
        isPlaying: false,
        isPaused: false,
        error: "No se pudo iniciar este sonido.",
        status: "Revisá el archivo de audio."
      }));
    }
  }

  function handlePauseTriggerSound(sound: TriggerSound) {
    const state = getTriggerSoundState(sound);
    const position = triggerAudioRefs.current[sound.id]?.pause() ?? state.elapsed;

    updateTriggerSoundState(sound.id, (currentState) => ({
      ...currentState,
      isPlaying: false,
      isPaused: true,
      elapsed: position,
      status: "Sonido pausado."
    }));
  }

  function handleResumeTriggerSound(sound: TriggerSound) {
    triggerAudioRefs.current[sound.id]?.resume();
    updateTriggerSoundState(sound.id, (state) => ({
      ...state,
      isPlaying: true,
      isPaused: false,
      status: "Sonido en reproducción."
    }));
  }

  async function handleStopTriggerSound(sound: TriggerSound) {
    await triggerAudioRefs.current[sound.id]?.stop();
    updateTriggerSoundState(sound.id, (state) => ({
      ...state,
      isPlaying: false,
      isPaused: false,
      elapsed: 0,
      duration: sound.duration,
      status: "Sonido detenido."
    }));
  }

  function handlePlayPauseTriggerSound(sound: TriggerSound) {
    const state = getTriggerSoundState(sound);

    if (state.isPlaying) {
      handlePauseTriggerSound(sound);
      return;
    }

    if (state.isPaused) {
      handleResumeTriggerSound(sound);
      return;
    }

    void handleStartTriggerSound(sound);
  }

  function moveSelectedTriggerSound(direction: -1 | 1) {
    if (!liveSong?.triggerSounds.length) {
      return;
    }

    const currentIndex = selectedTriggerSoundId
      ? liveSong.triggerSounds.findIndex((sound) => sound.id === selectedTriggerSoundId)
      : -1;
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + direction + liveSong.triggerSounds.length) % liveSong.triggerSounds.length;

    setSelectedTriggerSoundId(liveSong.triggerSounds[nextIndex].id);
  }

  function handleSeekLiveSong(position: number) {
    if (!liveDuration) {
      return;
    }

    const nextPosition = Math.max(0, Math.min(position, liveDuration));
    liveAudioRef.current?.seekTrackTo(nextPosition);
    setLiveElapsed(nextPosition);
    setIsLiveTrackEnded(nextPosition >= liveDuration);
  }

  function handleLiveToggle(field: "trackEnabled" | "clickEnabled") {
    if (!liveSong || isStageLocked) {
      return;
    }

    const nextSong: Song = {
      ...liveSong,
      [field]:
        field === "trackEnabled" ? Boolean(!liveSong.trackEnabled && liveSong.trackFileId) : !liveSong.clickEnabled
    };

    if (field === "trackEnabled" && !liveSong.trackFileId) {
      setLiveError("Esta canción no tiene pista cargada.");
      return;
    }

    if (!hasAnyPlaybackActive(nextSong, isRehearsalPlayback)) {
      setLiveError(
        isRehearsalPlayback
          ? "El ensayo necesita al menos una salida activa."
          : "En vivo no puede quedar click y pista apagados al mismo tiempo."
      );
      return;
    }

    setLiveError("");
    updateSong(liveSong.id, () => nextSong);
    applyLiveSongVolumes(nextSong);

    if (field === "trackEnabled" && hasTrackActive(nextSong) && liveAudioRef.current?.isTrackEnded()) {
      setLiveStatus("Track finalizado. Volvé al inicio o mové la línea de tiempo para escucharlo.");
      setIsLiveTrackEnded(true);
      return;
    }

    setLiveStatus(
      isLivePlaying
        ? `${describePlayback(nextSong)}${
            isRehearsalPlayback ? describeRehearsalTracks(nextSong) : ""
          } en reproducción.`
        : isLivePaused
          ? "Pausado."
          : "Listo para probar salida."
    );
  }

  function handleToggleChannelMode() {
    if (isStageLocked) {
      return;
    }

    const nextMode: AudioChannelMode = channelMode === "normal" ? "inverted" : "normal";
    setChannelMode(nextMode);
    liveAudioRef.current?.setChannelMode(nextMode);
    Object.values(triggerAudioRefs.current).forEach((player) => player.setChannelMode(nextMode));
  }

  function handleToggleKeepScreenAwake() {
    setKeepScreenAwake((currentValue) => !currentValue);
  }

  function renderKeyboardHelp() {
    return (
      <section className="keyboard-help">
        <span className="section-label">Atajos</span>
        <div>
          <span>Espacio: Play / Pausa</span>
          <span>N: Siguiente tema</span>
          <span>P: Tema anterior</span>
          <span>Flechas izquierda/derecha: seleccionar sonido</span>
          <span>Enter: disparar sonido seleccionado</span>
        </div>
      </section>
    );
  }

  function renderStageVolumeControls(song: Song) {
    const clickVolume = getClickVolume(song);
    const trackVolume = getTrackVolume(song);

    return (
      <div className="stage-volume-controls">
        <label className={isStageLocked ? "stage-volume-control disabled" : "stage-volume-control"}>
          <span>
            CLICK VOL <strong>{formatVolumePercent(clickVolume)}</strong>
          </span>
          <input
            aria-label="Volumen del click"
            disabled={isStageLocked}
            min={0}
            max={1}
            step={0.01}
            type="range"
            value={clickVolume}
            onChange={(event) =>
              handleSongVolumeChange(song.id, "clickVolume", Number(event.target.value))
            }
          />
        </label>

        <label
          className={
            song.trackFileId && !isStageLocked
              ? "stage-volume-control"
              : "stage-volume-control disabled"
          }
        >
          <span>
            TRACK VOL <strong>{formatVolumePercent(trackVolume)}</strong>
          </span>
          <input
            aria-label="Volumen de la pista"
            disabled={!song.trackFileId || isStageLocked}
            min={0}
            max={1}
            step={0.01}
            type="range"
            value={trackVolume}
            onChange={(event) =>
              handleSongVolumeChange(song.id, "trackVolume", Number(event.target.value))
            }
          />
        </label>
      </div>
    );
  }

  function renderRehearsalStemControls(song: Song) {
    const stems = [
      {
        kind: "voice" as const,
        label: "Voz guía",
        stem: song.rehearsalVoiceTrack
      },
      {
        kind: "guitar" as const,
        label: "Viola base (sin solo)",
        stem: song.rehearsalGuitarTrack
      }
    ];

    return (
      <section className="rehearsal-stem-controls">
        <div className="rehearsal-stem-controls-heading">
          <div>
            <span className="section-label">Pistas exclusivas de ensayo</span>
            <strong>Guías de la banda</strong>
          </div>
          <small>No se envían a Modo Live</small>
        </div>

        <div className="rehearsal-stem-control-grid">
          {stems.map(({ kind, label, stem }) => {
            const isLoaded = Boolean(stem.fileId);
            const isActive = hasRehearsalStemActive(stem);

            return (
              <article
                className={
                  isLoaded
                    ? isActive
                      ? "rehearsal-stem-control active"
                      : "rehearsal-stem-control"
                    : "rehearsal-stem-control missing"
                }
                key={kind}
              >
                <div className="rehearsal-stem-control-title">
                  <strong>{label}</strong>
                  <span>
                    {isLoaded
                      ? `${stem.fileName} · ${formatDuration(stem.duration)}`
                      : "Sin pista cargada"}
                  </span>
                </div>

                <button
                  aria-pressed={isActive}
                  className={isActive ? "indicator on" : "indicator off"}
                  disabled={!isLoaded || isStageLocked}
                  type="button"
                  onClick={() => handleRehearsalStemSwitch(song.id, kind, !isActive)}
                >
                  {isLoaded ? `${isActive ? "ON" : "OFF"}` : "SIN CARGAR"}
                </button>

                <label className={!isLoaded || isStageLocked ? "disabled" : ""}>
                  <span>
                    VOLUMEN <strong>{formatVolumePercent(stem.volume)}</strong>
                  </span>
                  <input
                    aria-label={`Volumen de ${label}`}
                    disabled={!isLoaded || isStageLocked}
                    min={0}
                    max={1}
                    step={0.01}
                    type="range"
                    value={stem.volume}
                    onChange={(event) =>
                      handleRehearsalStemVolumeChange(
                        song.id,
                        kind,
                        Number(event.target.value)
                      )
                    }
                  />
                </label>
              </article>
            );
          })}
        </div>
      </section>
    );
  }

  function renderTriggerSoundControls(song: Song) {
    if (!hasTriggerSounds(song)) {
      return null;
    }

    return (
      <section className="trigger-sounds-live-panel">
        <div className="trigger-sounds-live-heading">
          <span className="section-label">Sonidos disparables</span>
          <strong>{song.triggerSounds.length} cargado{song.triggerSounds.length === 1 ? "" : "s"}</strong>
        </div>

        <div className="trigger-sound-list">
          {song.triggerSounds.map((sound, index) => {
            const state = getTriggerSoundState(sound);
            const volume = getTriggerSoundVolume(sound);
            const duration = state.duration || sound.duration;
            const elapsed = duration ? Math.min(state.elapsed, duration) : state.elapsed;
            const progress = duration ? Math.min(Math.max((elapsed / duration) * 100, 0), 100) : 0;
            const elapsedLabel = formatDuration(elapsed) || "0:00";
            const durationLabel = formatDuration(duration) || "0:00";
            const isSelected = sound.id === selectedTriggerSoundId;

            return (
              <article
                className={
                  isSelected ? "trigger-sound-live-item selected" : "trigger-sound-live-item"
                }
                key={sound.id}
                onClick={() => setSelectedTriggerSoundId(sound.id)}
              >
                <div className="trigger-sound-header">
                  <div className="trigger-sound-title">
                    <span className="section-label">Sonido {index + 1}</span>
                    <strong>{sound.fileName}</strong>
                    <small>
                      {elapsedLabel} / {durationLabel}
                    </small>
                  </div>
                  <span className={state.isPlaying ? "stage-state playing" : "stage-state ready"}>
                    {state.isPlaying ? "PLAYING" : state.isPaused ? "PAUSED" : "READY"}
                  </span>
                </div>

                <div className="trigger-sound-progress" aria-hidden="true">
                  <span style={{ width: `${progress}%` }} />
                </div>

                <div className="trigger-sound-controls">
                  <label className="trigger-sound-volume">
                    <span>
                      VOL <strong>{formatVolumePercent(volume)}</strong>
                    </span>
                    <input
                      aria-label={`Volumen de ${sound.fileName}`}
                      disabled={isStageLocked}
                      min={0}
                      max={1}
                      step={0.01}
                      type="range"
                      value={volume}
                      onChange={(event) =>
                        handleTriggerSoundVolumeChange(song.id, sound.id, Number(event.target.value))
                      }
                    />
                  </label>

                  <div className="trigger-sound-actions">
                    <button
                      className="stage-button play"
                      type="button"
                      onClick={() => handlePlayPauseTriggerSound(sound)}
                    >
                      {state.isPlaying ? "PAUSE" : state.isPaused ? "RESUME" : "PLAY"}
                    </button>
                    <button
                      className="stage-button stop"
                      type="button"
                      onClick={() => void handleStopTriggerSound(sound)}
                      disabled={!state.isPlaying && !state.isPaused && state.elapsed === 0}
                    >
                      STOP
                    </button>
                  </div>
                </div>

                <div className="stage-message compact-message">
                  <span>{state.status}</span>
                  {state.error && <span className="form-error">{state.error}</span>}
                </div>
              </article>
            );
          })}
        </div>
      </section>
    );
  }

  async function handleToggleFullscreen() {
    const target = liveStageRef.current;

    if (!target) {
      return;
    }

    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        setIsLiveFullscreen(false);
        return;
      }

      if (!target.requestFullscreen) {
        setIsLiveFullscreen(true);
        setLiveStatus("Modo escenario activo. En iPhone, para pantalla completa real usá Agregar a inicio.");
        return;
      }

      await target.requestFullscreen();
      setIsLiveFullscreen(true);
    } catch {
      setIsLiveFullscreen(true);
      setLiveStatus("Modo escenario activo. Si Safari no permite fullscreen, agregá la app a inicio.");
    }
  }

  function handleShowSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selectedProject) {
      return;
    }

    const title = showForm.title.trim();

    if (!title) {
      return;
    }

    if (showMode.type === "edit") {
      updateProject(selectedProject.id, (project) => ({
        ...project,
        shows: project.shows.map((show) =>
          show.id === showMode.showId
            ? {
                ...show,
                title,
                date: showForm.date,
                notes: showForm.notes.trim(),
                updatedAt: new Date().toISOString()
              }
            : show
        )
      }));
    } else {
      const now = new Date().toISOString();
      const show: Show = {
        id: createId(),
        title,
        date: showForm.date,
        songIds: [],
        notes: showForm.notes.trim(),
        createdAt: now,
        updatedAt: now
      };

      updateProject(selectedProject.id, (project) => ({
        ...project,
        shows: [show, ...project.shows]
      }));
      setSelectedShowId(show.id);
      setAppScreen("show");
    }

    setShowMode({ type: "create" });
    setShowForm(emptyShowForm);
    setIsShowCreatorOpen(false);
  }

  function handleEditShow(show: Show) {
    setShowMode({ type: "edit", showId: show.id });
    setShowForm({
      title: show.title,
      date: show.date,
      notes: show.notes
    });
  }

  function handleOpenShow(showId: string) {
    setSelectedShowId(showId);
    setShowMode({ type: "create" });
    setShowForm(emptyShowForm);
    setLiveError("");
    setAppScreen("show");
  }

  function handleDeleteShow(showId: string) {
    if (!selectedProject) {
      return;
    }

    const show = selectedProject.shows.find((currentShow) => currentShow.id === showId);
    const confirmed = window.confirm(`Borrar el show "${show?.title ?? ""}"?`);

    if (!confirmed) {
      return;
    }

    updateProject(selectedProject.id, (project) => ({
      ...project,
      shows: project.shows.filter((currentShow) => currentShow.id !== showId)
    }));

    if (selectedShowId === showId) {
      const nextShow = selectedProject.shows.find((currentShow) => currentShow.id !== showId);
      setSelectedShowId(nextShow?.id ?? null);
      setLiveViewShowId((currentShowId) => (currentShowId === showId ? null : currentShowId));
      setAppScreen(nextShow ? "project" : "project");
    }

    if (showMode.type === "edit" && showMode.showId === showId) {
      setShowMode({ type: "create" });
      setShowForm(emptyShowForm);
    }
  }

  function handleExportSelectedShow() {
    if (!selectedShow) {
      setLiveError("No hay show seleccionado para exportar.");
      return;
    }

    const lines = [
      `Show: ${selectedShow.title || "-"}`,
      `Fecha: ${selectedShow.date || "-"}`,
      `Notas: ${selectedShow.notes || "-"}`,
      "",
      "Temas:",
      ...getShowSongLines(selectedShowSongs)
    ];
    const blob = new Blob([`${lines.join("\n")}\n`], { type: "text/plain;charset=utf-8" });
    const link = document.createElement("a");
    const safeTitle = (selectedShow.title || "show")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase();

    link.href = URL.createObjectURL(blob);
    link.download = `${safeTitle || "show"}-setlist.txt`;
    link.click();
    URL.revokeObjectURL(link.href);
    setLiveError("");
  }

  function handleAddSongToShow(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!selectedProject || !selectedShow || !songToAddId) {
      return;
    }

    updateProject(selectedProject.id, (project) => ({
      ...project,
      shows: project.shows.map((show) =>
        show.id === selectedShow.id
          ? {
              ...show,
              songIds: show.songIds.includes(songToAddId)
                ? show.songIds
                : [...show.songIds, songToAddId],
              updatedAt: new Date().toISOString()
            }
          : show
      )
    }));
  }

  function moveShowSong(index: number, direction: -1 | 1) {
    if (!selectedProject || !selectedShow) {
      return;
    }

    const nextIndex = index + direction;

    if (nextIndex < 0 || nextIndex >= selectedShow.songIds.length) {
      return;
    }

    const nextSongIds = [...selectedShow.songIds];
    const [songId] = nextSongIds.splice(index, 1);
    nextSongIds.splice(nextIndex, 0, songId);

    updateProject(selectedProject.id, (project) => ({
      ...project,
      shows: project.shows.map((show) =>
        show.id === selectedShow.id
          ? {
              ...show,
              songIds: nextSongIds,
              updatedAt: new Date().toISOString()
            }
          : show
      )
    }));
  }

  function removeSongFromShow(songId: string) {
    if (!selectedProject || !selectedShow) {
      return;
    }

    updateProject(selectedProject.id, (project) => ({
      ...project,
      shows: project.shows.map((show) =>
        show.id === selectedShow.id
          ? {
              ...show,
              songIds: show.songIds.filter((currentSongId) => currentSongId !== songId),
              updatedAt: new Date().toISOString()
            }
          : show
      )
    }));
  }

  function closeSongEditor() {
    setSongMode({ type: "create" });
    setSongForm(emptySongForm);
    setTrackError("");
    setRehearsalStemError("");
    setTriggerSoundError("");
    setIsSongEditorOpen(false);
  }

  function renderClickVisualizer(song: Song) {
    const activeBeat =
      isLivePlaying && hasClickActive(song) ? liveVisualBeat : -1;

    return (
      <section
        className={isLivePlaying && hasClickActive(song) ? "click-visualizer playing" : "click-visualizer"}
        aria-label={
          activeBeat >= 0
            ? `Click visual: pulso ${activeBeat + 1} de ${song.timeSignatureNumerator}`
            : "Click visual detenido"
        }
      >
        <span className="section-label">Click visual</span>
        <div className="click-beats" aria-hidden="true">
          {Array.from({ length: song.timeSignatureNumerator }, (_, index) => (
            <i
              className={`${index === 0 ? "accent " : ""}${index === activeBeat ? "active" : ""}`.trim()}
              key={index}
            />
          ))}
        </div>
        <strong>{activeBeat >= 0 ? `${activeBeat + 1} / ${song.timeSignatureNumerator}` : "LISTO"}</strong>
      </section>
    );
  }

  function renderSongEditorModal() {
    if (!isSongEditorOpen) {
      return null;
    }

    return (
      <div
        className="modal-backdrop"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            closeSongEditor();
          }
        }}
      >
        <section
          aria-labelledby="song-editor-title"
          aria-modal="true"
          className="song-editor-modal"
          role="dialog"
        >
          <form className="form-stack" onSubmit={handleSongSubmit}>
            <div className="section-header compact modal-header">
              <div>
                <span className="section-label">
                  {songMode.type === "edit" ? "Editar tema" : "Nuevo tema"}
                </span>
                <h2 id="song-editor-title">
                  {songMode.type === "edit" ? songForm.title || "Tema" : "Crear tema"}
                </h2>
              </div>
              <div className="editor-header-actions">
                <button className="secondary-button" type="button" onClick={closeSongEditor}>
                  Cerrar
                </button>
                {songMode.type === "edit" && (
                  <button
                    className="danger-button"
                    type="button"
                    onClick={() => void handleDeleteSong(songMode.songId)}
                  >
                    Borrar tema
                  </button>
                )}
              </div>
            </div>

            <div className="song-grid">
              <label className="wide-field">
                Título
                <input
                  autoFocus
                  value={songForm.title}
                  onChange={(event) =>
                    setSongForm((current) => ({ ...current, title: event.target.value }))
                  }
                  required
                />
              </label>
              <div className="field-group">
                <span className="field-label-row">
                  <label htmlFor="song-bpm">BPM</label>
                  {detectedBpm ? (
                    <button
                      className="inline-tempo-button"
                      type="button"
                      onClick={() => setSongForm((current) => ({ ...current, bpm: detectedBpm }))}
                    >
                      Usar {formatBpm(detectedBpm)}
                    </button>
                  ) : null}
                </span>
                <input
                  id="song-bpm"
                  min={20}
                  max={300}
                  step={0.01}
                  type="number"
                  value={songForm.bpm}
                  onChange={(event) =>
                    setSongForm((current) => ({ ...current, bpm: Number(event.target.value) }))
                  }
                />
              </div>
              <label>
                Compás arriba
                <input
                  min={1}
                  max={16}
                  type="number"
                  value={songForm.timeSignatureNumerator}
                  onChange={(event) =>
                    setSongForm((current) => ({
                      ...current,
                      timeSignatureNumerator: Number(event.target.value)
                    }))
                  }
                />
              </label>
              <label>
                Compás abajo
                <select
                  value={songForm.timeSignatureDenominator}
                  onChange={(event) =>
                    setSongForm((current) => ({
                      ...current,
                      timeSignatureDenominator: Number(event.target.value)
                    }))
                  }
                >
                  {denominatorOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Count-in
                <input
                  min={0}
                  max={8}
                  type="number"
                  value={songForm.countInBars}
                  onChange={(event) =>
                    setSongForm((current) => ({ ...current, countInBars: Number(event.target.value) }))
                  }
                />
              </label>
              <label className="wide-field">
                Notas
                <textarea
                  value={songForm.notes}
                  onChange={(event) =>
                    setSongForm((current) => ({ ...current, notes: event.target.value }))
                  }
                  rows={3}
                />
              </label>
            </div>

            <div className="track-panel">
              <div>
                <span className="section-label">Audio</span>
                <p>
                  {songForm.trackFileName
                    ? `${songForm.trackFileName} · ${formatDuration(songForm.trackDuration)}`
                    : "Sin pista cargada."}
                </p>
              </div>
              {songMode.type === "edit" ? (
                <div className="track-actions">
                  <label className="file-button">
                    {songForm.trackFileName ? "Reemplazar pista" : "Agregar pista"}
                    <input
                      accept=".mp3,.wav,.m4a,.aac,audio/*"
                      type="file"
                      onChange={handleTrackFileChange}
                    />
                  </label>
                  {songForm.trackFileName && (
                    <button className="danger-button" type="button" onClick={handleDeleteTrack}>
                      Eliminar pista
                    </button>
                  )}
                </div>
              ) : (
                <p className="empty-state">Guardá el tema para cargar una pista.</p>
              )}
              {trackError && <p className="form-error">{trackError}</p>}
              <div className="live-toggle-grid">
                <label className="switch-row">
                  <input
                    checked={songForm.clickEnabled}
                    type="checkbox"
                    onChange={(event) =>
                      setSongForm((current) => ({ ...current, clickEnabled: event.target.checked }))
                    }
                  />
                  Click activo
                </label>
                <label className="switch-row">
                  <input
                    checked={songForm.clickAccentEnabled}
                    type="checkbox"
                    onChange={(event) =>
                      setSongForm((current) => ({
                        ...current,
                        clickAccentEnabled: event.target.checked
                      }))
                    }
                  />
                  Acento de compás
                </label>
                <label className="switch-row">
                  <input
                    checked={songForm.trackEnabled}
                    disabled={!songForm.trackFileId}
                    type="checkbox"
                    onChange={(event) =>
                      setSongForm((current) => ({ ...current, trackEnabled: event.target.checked }))
                    }
                  />
                  Track activo
                </label>
              </div>
            </div>

            <div className="track-panel rehearsal-stem-editor-panel">
              <div>
                <span className="section-label">Pistas exclusivas de ensayo</span>
                <p>Voz guía y viola base. Nunca se cargan ni suenan en Modo Live.</p>
              </div>
              {songMode.type === "edit" ? (
                <div className="rehearsal-stem-editor-list">
                  {(
                    [
                      ["voice", "Voz guía", "rehearsalVoiceTrack"],
                      ["guitar", "Viola base (sin solo)", "rehearsalGuitarTrack"]
                    ] as const
                  ).map(([kind, label, field]) => {
                    const stem = songForm[field];

                    return (
                      <article className="rehearsal-stem-editor-item" key={kind}>
                        <div>
                          <strong>{label}</strong>
                          <span>
                            {stem.fileName
                              ? `${stem.fileName} · ${formatDuration(stem.duration)}`
                              : "Sin pista cargada"}
                          </span>
                        </div>
                        <div className="track-actions">
                          <label className="file-button secondary-file-button">
                            {stem.fileName ? "Reemplazar" : "Cargar pista"}
                            <input
                              accept=".mp3,.wav,.m4a,.aac,audio/*"
                              type="file"
                              onChange={(event) =>
                                void handleRehearsalStemFileChange(event, kind)
                              }
                            />
                          </label>
                          {stem.fileName && (
                            <button
                              className="danger-button"
                              type="button"
                              onClick={() => void handleDeleteRehearsalStem(kind)}
                            >
                              Eliminar
                            </button>
                          )}
                        </div>
                        <label className="switch-row">
                          <input
                            checked={stem.enabled}
                            disabled={!stem.fileId}
                            type="checkbox"
                            onChange={(event) =>
                              setSongForm((current) => ({
                                ...current,
                                [field]: { ...current[field], enabled: event.target.checked }
                              }))
                            }
                          />
                          Activa al entrar a ensayo
                        </label>
                      </article>
                    );
                  })}
                </div>
              ) : (
                <p className="empty-state">Guardá el tema para cargar las pistas de ensayo.</p>
              )}
              {rehearsalStemError && <p className="form-error">{rehearsalStemError}</p>}
            </div>

            <div className="track-panel trigger-sound-editor-panel">
              <div>
                <span className="section-label">Sonidos disparables</span>
                <p>
                  {songForm.triggerSounds.length > 0
                    ? `${songForm.triggerSounds.length} sonido${songForm.triggerSounds.length === 1 ? "" : "s"} cargado${songForm.triggerSounds.length === 1 ? "" : "s"}.`
                    : "Sin sonidos disparables."}
                </p>
              </div>
              {songMode.type === "edit" ? (
                <>
                  <label className="file-button">
                    Agregar sonido disparable
                    <input
                      accept=".mp3,.wav,.m4a,.aac,audio/*"
                      type="file"
                      onChange={(event) => void handleTriggerSoundFileChange(event)}
                    />
                  </label>
                  {songForm.triggerSounds.length > 0 && (
                    <div className="trigger-sound-editor-list">
                      {songForm.triggerSounds.map((sound, index) => (
                        <article className="trigger-sound-editor-item" key={sound.id}>
                          <div>
                            <strong>{index + 1}. {sound.fileName}</strong>
                            <span>{formatDuration(sound.duration)}</span>
                          </div>
                          <div className="track-actions">
                            <label className="file-button secondary-file-button">
                              Reemplazar
                              <input
                                accept=".mp3,.wav,.m4a,.aac,audio/*"
                                type="file"
                                onChange={(event) => void handleTriggerSoundFileChange(event, sound.id)}
                              />
                            </label>
                            <button
                              className="danger-button"
                              type="button"
                              onClick={() => void handleDeleteTriggerSound(sound)}
                            >
                              Eliminar
                            </button>
                          </div>
                        </article>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="empty-state">Guardá el tema para cargar sonidos disparables.</p>
              )}
              {triggerSoundError && <p className="form-error">{triggerSoundError}</p>}
            </div>

            <div className="modal-footer">
              <button className="secondary-button" type="button" onClick={closeSongEditor}>
                Cancelar
              </button>
              <button type="submit">
                {songMode.type === "edit" ? "Guardar tema" : "Crear tema"}
              </button>
            </div>
          </form>
        </section>
      </div>
    );
  }

  if (!isLoggedIn) {
    return (
      <main className="login-shell">
        <form className="login-card" onSubmit={handleLogin}>
          <span className="app-kicker">metronomo-live</span>
          <h1>Ingreso admin</h1>
          <label>
            Usuario
            <input
              value={loginName}
              onChange={(event) => setLoginName(event.target.value)}
              autoComplete="username"
            />
          </label>
          <label>
            Contraseña
            <input
              value={loginPassword}
              onChange={(event) => setLoginPassword(event.target.value)}
              type="password"
              autoComplete="current-password"
            />
          </label>
          {loginError && <p className="form-error">{loginError}</p>}
          <button type="submit">Entrar</button>
        </form>
      </main>
    );
  }

  if (appScreen === "dashboard") {
    return (
      <main className="app-shell screen-shell">
        <header className="app-header">
          <div>
            <span className="app-kicker">metronomo-live</span>
            <h1>Tus proyectos</h1>
            <p>
              {projects.length} {projects.length === 1 ? "proyecto musical" : "proyectos musicales"}
            </p>
          </div>
          <button className="secondary-button" type="button" onClick={handleLogout}>
            Salir
          </button>
        </header>

        <section className="dashboard-workspace">
          <TempoFinder onTempoDetected={setDetectedBpm} />

          <div className="dashboard-project-column">
            <section className="panel-section dashboard-projects-panel">
              <div className="section-header compact">
                <div>
                  <span className="section-label">Elegí dónde trabajar</span>
                  <h2>Proyectos</h2>
                </div>
                <strong className="project-count">{projects.length}</strong>
              </div>

              <div className="project-card-grid">
                {projects.length === 0 ? (
                  <div className="empty-panel compact-empty-panel">
                    <h2>Sin proyectos</h2>
                    <p>Creá tu primer proyecto para cargar temas y armar shows.</p>
                  </div>
                ) : (
                  projects.map((project) => (
                    <button
                      className="project-card"
                      key={project.id}
                      type="button"
                      onClick={() => handleOpenProject(project.id)}
                    >
                      <span className="project-card-label">Proyecto musical</span>
                      <strong>{project.name}</strong>
                      {project.description ? <span>{project.description}</span> : null}
                      <span className="project-card-meta">
                        <span>{project.songs.length} temas</span>
                        <span>{project.shows.length} shows</span>
                        <b>Abrir proyecto →</b>
                      </span>
                    </button>
                  ))
                )}
              </div>
            </section>

            <form
              className="panel-section form-stack create-project-panel"
              onSubmit={handleCreateProject}
            >
              <div>
                <span className="section-label">Nuevo</span>
                <h2>Crear proyecto</h2>
              </div>
              <div className="create-project-fields">
                <label>
                  Nombre
                  <input
                    value={newProjectForm.name}
                    onChange={(event) =>
                      setNewProjectForm((current) => ({ ...current, name: event.target.value }))
                    }
                    placeholder="Ej: Los sueños del equilibrio"
                    required
                  />
                </label>
                <label>
                  Descripción
                  <input
                    value={newProjectForm.description}
                    onChange={(event) =>
                      setNewProjectForm((current) => ({
                        ...current,
                        description: event.target.value
                      }))
                    }
                    placeholder="Opcional"
                  />
                </label>
                <button type="submit">Crear proyecto</button>
              </div>
            </form>

            <section className="backup-panel dashboard-backup-panel">
              <div>
                <span className="section-label">Backup</span>
                <h2>Exportar / importar</h2>
              </div>
              <div className="backup-groups">
                <div className="backup-group primary-backup-group">
                  <strong>Completo con audios</strong>
                  <button
                    type="button"
                    onClick={() => void handleExportFullBackup()}
                    disabled={isFullBackupBusy}
                  >
                    {isFullBackupBusy ? "Procesando..." : "Exportar completo"}
                  </button>
                  <label className="backup-mode-field">
                    Al importar
                    <select
                      value={fullBackupImportMode}
                      disabled={isFullBackupBusy}
                      onChange={(event) =>
                        setFullBackupImportMode(event.target.value as FullBackupImportMode)
                      }
                    >
                      <option value="merge">Combinar sin borrar</option>
                      <option value="replace">Reemplazar proyectos</option>
                    </select>
                  </label>
                  <button
                    className="file-button secondary-file-button"
                    disabled={isFullBackupBusy}
                    type="button"
                    onClick={() => fullBackupInputRef.current?.click()}
                  >
                    Importar completo
                  </button>
                  <input
                    ref={fullBackupInputRef}
                    disabled={isFullBackupBusy}
                    hidden
                    type="file"
                    onChange={(event) => void handleImportFullBackup(event)}
                  />
                </div>

                <div className="backup-group compact-backup-group">
                  <strong>JSON sin audios</strong>
                  <div className="backup-actions">
                    <button className="secondary-button" type="button" onClick={handleExportBackup}>
                      Exportar JSON
                    </button>
                    <label className="file-button secondary-file-button">
                      Importar JSON
                      <input
                        accept=".json,application/json"
                        type="file"
                        onChange={handleImportBackup}
                      />
                    </label>
                  </div>
                </div>
              </div>
              {backupStatus && <p className="backup-status">{backupStatus}</p>}
              {backupError && <p className="form-error">{backupError}</p>}
            </section>
          </div>
        </section>

        <section className="local-data-notice dashboard-data-notice">
          <strong>Datos locales</strong>
          <span>
            Los proyectos, canciones y shows se guardan en este dispositivo. Para pasar datos a otro
            celular, usá exportar/importar backup.
          </span>
        </section>
      </main>
    );
  }

  if (appScreen === "project" && selectedProject) {
    return (
      <main className="app-shell screen-shell">
        <header className="app-header">
          <div>
            <span className="app-kicker">Proyecto</span>
            <h1>{selectedProject.name}</h1>
            <p>{selectedProject.songs.length} temas · {selectedProject.shows.length} shows</p>
          </div>
          <div className="project-header-actions">
            <button
              className="secondary-button compact-button"
              type="button"
              onClick={() => setIsProjectEditorOpen((current) => !current)}
            >
              {isProjectEditorOpen ? "Cerrar edición" : "Editar proyecto"}
            </button>
            <button className="secondary-button compact-button" type="button" onClick={() => void handleBackToDashboard()}>
              Volver
            </button>
          </div>
        </header>

        <div className="project-detail-stack">
          {isProjectEditorOpen && (
          <section className="panel-section project-edit-panel">
            <form className="form-stack" onSubmit={handleSaveProject}>
              <div className="section-header compact">
                <div>
                  <span className="section-label">Datos</span>
                  <h2>Proyecto</h2>
                </div>
              </div>
              <label>
                Nombre
                <input
                  value={projectForm.name}
                  onChange={(event) =>
                    setProjectForm((current) => ({ ...current, name: event.target.value }))
                  }
                  required
                />
              </label>
              <label>
                Descripción
                <textarea
                  value={projectForm.description}
                  onChange={(event) =>
                    setProjectForm((current) => ({ ...current, description: event.target.value }))
                  }
                  rows={3}
                />
              </label>
              <button type="submit">Guardar proyecto</button>
            </form>
          </section>
          )}

          <section className="panel-section">
            <div className="section-header compact">
              <button
                aria-expanded={areShowsExpanded}
                className="section-collapse-button"
                type="button"
                onClick={() => setAreShowsExpanded((current) => !current)}
              >
                <span className="section-label">Shows</span>
                <strong>Shows</strong>
                <span>{selectedProject.shows.length} guardado{selectedProject.shows.length === 1 ? "" : "s"}</span>
                <b aria-hidden="true">{areShowsExpanded ? "−" : "+"}</b>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMode({ type: "create" });
                  setShowForm(emptyShowForm);
                  setAreShowsExpanded(true);
                  setIsShowCreatorOpen((current) => !current);
                }}
              >
                Crear show
              </button>
            </div>

            {areShowsExpanded && (
            <>
            {isShowCreatorOpen && (
            <form className="form-stack" onSubmit={handleShowSubmit}>
              <label>
                Nombre
                <input
                  value={showForm.title}
                  onChange={(event) =>
                    setShowForm((current) => ({ ...current, title: event.target.value }))
                  }
                  placeholder="Ej: Show 13 de mayo"
                  required
                />
              </label>
              <label>
                Fecha
                <input
                  value={showForm.date}
                  onChange={(event) =>
                    setShowForm((current) => ({ ...current, date: event.target.value }))
                  }
                  type="date"
                />
              </label>
              <button type="submit">Crear show</button>
            </form>
            )}

            <div className="show-list">
              {selectedProject.shows.length === 0 ? (
                <p className="empty-state">Todavía no hay shows.</p>
              ) : (
                selectedProject.shows.map((show) => (
                  <article className="show-card" key={show.id}>
                    <div>
                      <strong>{show.title}</strong>
                      <span>
                        {formatShowDate(show.date)} · {show.songIds.length} canciones
                      </span>
                    </div>
                    <div className="song-actions">
                      <button type="button" onClick={() => handleOpenShow(show.id)}>
                        Preparar show
                      </button>
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => handleOpenLiveView(show)}
                        disabled={show.songIds.length === 0}
                      >
                        Modo Live
                      </button>
                    </div>
                  </article>
                ))
              )}
            </div>
            {liveError && <p className="form-error">{liveError}</p>}
            </>
            )}
          </section>

          <section className="panel-section rehearsal-entry-panel">
            <div className="section-header compact">
              <div>
                <span className="section-label">Ensayo</span>
                <h2>Ensayo libre</h2>
                <p>Probá cualquier tema del repertorio sin seguir un setlist.</p>
              </div>
              <button
                type="button"
                onClick={handleOpenRehearsalView}
                disabled={rehearsalSongs.length === 0}
              >
                Ensayar repertorio
              </button>
            </div>
          </section>

          <section className="panel-section">
            <div className="section-header compact">
              <button
                aria-expanded={areSongsExpanded}
                className="section-collapse-button"
                type="button"
                onClick={() => setAreSongsExpanded((current) => !current)}
              >
                <span className="section-label">Temas</span>
                <strong>Temas</strong>
                <span>{selectedProject.songs.length} cargado{selectedProject.songs.length === 1 ? "" : "s"}</span>
                <b aria-hidden="true">{areSongsExpanded ? "−" : "+"}</b>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSongMode({ type: "create" });
                  setSongForm(emptySongForm);
                  setTrackError("");
                  setTriggerSoundError("");
                  setAreSongsExpanded(true);
                  setIsSongEditorOpen(true);
                }}
              >
                Crear tema
              </button>
            </div>

            {renderSongEditorModal()}

            {areSongsExpanded && (
            <>
            {selectedProject.songs.length > 0 && (
              <div className="repertoire-toolbar">
                <label className="repertoire-search">
                  Buscar tema
                  <input
                    type="search"
                    value={songSearch}
                    onChange={(event) => setSongSearch(event.target.value)}
                    placeholder="Nombre o nota"
                  />
                </label>
                <label>
                  Mostrar
                  <select
                    value={songFilter}
                    onChange={(event) => setSongFilter(event.target.value as SongFilter)}
                  >
                    <option value="all">Todos</option>
                    <option value="click">Con click</option>
                    <option value="track">Con pista</option>
                    <option value="triggers">Con disparables</option>
                    <option value="silent">Sin salida activa</option>
                  </select>
                </label>
                <span className="repertoire-result-count" aria-live="polite">
                  {visibleProjectSongs.length} de {selectedProject.songs.length}
                </span>
              </div>
            )}

            <div className="song-list compact-song-list">
              {selectedProject.songs.length === 0 ? (
                <p className="empty-state">Sin temas cargados.</p>
              ) : visibleProjectSongs.length === 0 ? (
                <div className="empty-filter-state">
                  <strong>No hay coincidencias</strong>
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => {
                      setSongSearch("");
                      setSongFilter("all");
                    }}
                  >
                    Limpiar búsqueda
                  </button>
                </div>
              ) : (
                visibleProjectSongs.map((song) => (
                  <article className="song-row" key={song.id}>
                    <span className="song-row-number">
                      {selectedProject.songs.findIndex((projectSong) => projectSong.id === song.id) + 1}
                    </span>
                    <div className="song-row-title">
                      <strong>{song.title}</strong>
                      <small>
                        {formatBpm(song.bpm)} BPM · {song.timeSignatureNumerator}/
                        {song.timeSignatureDenominator}
                      </small>
                    </div>
                    <div className="song-row-status">
                      <span className={hasClickActive(song) ? "status-chip active" : "status-chip"}>
                        Click {hasClickActive(song) ? "ON" : "OFF"}
                      </span>
                      {song.trackFileId && (
                        <span className={hasTrackActive(song) ? "status-chip active" : "status-chip"}>
                          Pista {hasTrackActive(song) ? "ON" : "OFF"}
                        </span>
                      )}
                      {hasTriggerSounds(song) && (
                        <span className="status-chip trigger">
                          {song.triggerSounds.length} disparable{song.triggerSounds.length === 1 ? "" : "s"}
                        </span>
                      )}
                    </div>
                    <button
                      className="secondary-button song-row-edit"
                      type="button"
                      onClick={() => handleEditSong(song)}
                    >
                      Editar
                    </button>
                  </article>
                ))
              )}
            </div>
            </>
            )}
          </section>

          <section className="danger-zone">
            <div>
              <span className="section-label">Zona peligrosa</span>
              <h2>Borrar proyecto</h2>
              <p>Esta acción elimina el proyecto, sus temas y sus shows de este dispositivo.</p>
            </div>
            <button className="danger-button" type="button" onClick={handleDeleteProject}>
              Borrar proyecto
            </button>
          </section>
        </div>
      </main>
    );
  }

  if (appScreen === "show" && selectedProject && selectedShow) {
    return (
      <main className="app-shell screen-shell">
        <header className="app-header">
          <div>
            <span className="app-kicker">{selectedProject.name}</span>
            <h1>{selectedShow.title}</h1>
            <p>{formatShowDate(selectedShow.date)} · {selectedShowSongs.length} canciones</p>
          </div>
          <button className="secondary-button" type="button" onClick={() => void handleBackToProject()}>
            Volver al proyecto
          </button>
        </header>

        <section className="show-editor-screen">
          <div className="setlist-panel">
            <div className="section-header compact">
              <div>
                <span className="section-label">Setlist</span>
                <h2>Orden del show</h2>
              </div>
              <div className="song-actions">
                <button
                  type="button"
                  onClick={() => handleOpenShowRehearsal(selectedShow)}
                  disabled={selectedShowSongs.length === 0}
                >
                  Ensayar show
                </button>
                <button
                  className="live-mode-button"
                  type="button"
                  onClick={() => handleOpenLiveView(selectedShow)}
                  disabled={selectedShowSongs.length === 0}
                >
                  Modo escenario
                </button>
                <button className="secondary-button" type="button" onClick={handleExportSelectedShow}>
                  Exportar TXT
                </button>
                <button type="button" onClick={() => handleEditShow(selectedShow)}>
                  Editar datos
                </button>
                <button
                  className="danger-button"
                  type="button"
                  onClick={() => handleDeleteShow(selectedShow.id)}
                >
                  Borrar show
                </button>
              </div>
            </div>

            {showMode.type === "edit" && (
              <form className="form-stack" onSubmit={handleShowSubmit}>
                <label>
                  Nombre
                  <input
                    value={showForm.title}
                    onChange={(event) =>
                      setShowForm((current) => ({ ...current, title: event.target.value }))
                    }
                    required
                  />
                </label>
                <label>
                  Fecha
                  <input
                    value={showForm.date}
                    onChange={(event) =>
                      setShowForm((current) => ({ ...current, date: event.target.value }))
                    }
                    type="date"
                  />
                </label>
                <button type="submit">Guardar show</button>
              </form>
            )}

            <form className="add-song-form" onSubmit={handleAddSongToShow}>
              <label>
                Agregar canción
                <select
                  value={songToAddId}
                  onChange={(event) => setSongToAddId(event.target.value)}
                  disabled={availableSongsForShow.length === 0}
                >
                  {availableSongsForShow.length === 0 ? (
                    <option value="">No hay canciones disponibles</option>
                  ) : (
                    availableSongsForShow.map((song) => (
                      <option key={song.id} value={song.id}>
                        {song.title}
                      </option>
                    ))
                  )}
                </select>
              </label>
              <button type="submit" disabled={availableSongsForShow.length === 0}>
                Agregar
              </button>
            </form>

            <div className="setlist">
              {selectedShowSongs.length === 0 ? (
                <p className="empty-state">Este show todavía no tiene canciones.</p>
              ) : (
                selectedShowSongs.map((song, index) => (
                  <article className="setlist-item" key={song.id}>
                    <strong>
                      {index + 1}. {song.title}
                    </strong>
                    <span>
                      {formatBpm(song.bpm)} BPM · {song.timeSignatureNumerator}/
                      {song.timeSignatureDenominator} · {describePlayback(song)}
                      {describeTriggerSounds(song)}
                    </span>
                    <div className="setlist-actions">
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => moveShowSong(index, -1)}
                        disabled={index === 0}
                      >
                        Subir
                      </button>
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => moveShowSong(index, 1)}
                        disabled={index === selectedShowSongs.length - 1}
                      >
                        Bajar
                      </button>
                      <button
                        className="secondary-button"
                        type="button"
                        onClick={() => void handleEditSong(song)}
                      >
                        Editar tema
                      </button>
                      <button
                        className="danger-button"
                        type="button"
                        onClick={() => removeSongFromShow(song.id)}
                      >
                        Quitar
                      </button>
                    </div>
                  </article>
                ))
              )}
            </div>
          </div>
        </section>
        {renderSongEditorModal()}
      </main>
    );
  }

  if (appScreen === "rehearsal" && selectedProject) {
    return (
      <main className="live-stage-shell rehearsal-shell" ref={liveStageRef}>
        <header className="live-stage-header">
          <div>
            <span className="app-kicker">{selectedProject.name}</span>
            <h1>Modo Ensayo</h1>
            <p>{rehearsalSongs.length} temas disponibles</p>
          </div>
          <div className="live-header-actions">
            <button
              aria-pressed={isStageLocked}
              className={isStageLocked ? "stage-safety-button active" : "secondary-button"}
              type="button"
              onClick={() => setIsStageLocked((currentValue) => !currentValue)}
            >
              Ajustes {isStageLocked ? "bloqueados" : "libres"}
            </button>
            <button
              aria-pressed={keepScreenAwake}
              className={keepScreenAwake ? "stage-safety-button active" : "secondary-button"}
              type="button"
              onClick={handleToggleKeepScreenAwake}
            >
              Pantalla {keepScreenAwake ? (isWakeLockActive ? "encendida" : "ON") : "OFF"}
            </button>
            <button className="secondary-button" type="button" onClick={() => void handleToggleFullscreen()}>
              {isLiveFullscreen ? "Salir pantalla completa" : "Pantalla completa"}
            </button>
            <button className="secondary-button" type="button" onClick={() => void handleCloseLiveView()}>
              Volver al proyecto
            </button>
          </div>
        </header>

        <section
          className={liveSong && hasTriggerSounds(liveSong) ? "rehearsal-stage has-trigger-sounds" : "rehearsal-stage"}
        >
          <aside className="rehearsal-song-list">
            <span className="section-label">Temas del proyecto</span>
            {rehearsalSongs.length === 0 ? (
              <p className="empty-state">No hay temas disponibles para ensayo.</p>
            ) : (
              rehearsalSongs.map((song, index) => (
                <button
                  className={song.id === liveSong?.id ? "rehearsal-song-button active" : "rehearsal-song-button"}
                  key={song.id}
                  ref={song.id === liveSong?.id ? activeRehearsalSongRef : null}
                  type="button"
                  onClick={() => void handleSelectLiveSong(song.id)}
                >
                  <span>{index + 1}</span>
                  <div>
                    <strong>{song.title}</strong>
                    <small>
                      {formatBpm(song.bpm)} BPM · {describePlayback(song)}
                      {describeRehearsalTracks(song)}
                      {describeTriggerSounds(song)}
                    </small>
                  </div>
                </button>
              ))
            )}
          </aside>

          {liveSong ? (
            <div className="stage-main rehearsal-player">
              <div className="stage-topline">
                <span className={`stage-state ${liveStageState.toLowerCase()}`}>{liveStageState}</span>
                <span>
                  Tema {liveSongIndex + 1} de {activePlaybackSongs.length}
                </span>
              </div>

              <div className="live-meter">
                <div className="live-meter-heading">
                  <h2>{liveSong.title}</h2>
                  <button
                    className="secondary-button compact-button"
                    type="button"
                    onClick={() => void handleEditSong(liveSong)}
                  >
                    Editar tema
                  </button>
                </div>
                <strong>{formatBpm(liveSong.bpm)} BPM</strong>
                <p>
                  {liveSong.timeSignatureNumerator}/{liveSong.timeSignatureDenominator} · Count-in{" "}
                  {liveSong.countInBars}
                </p>
              </div>

              {renderClickVisualizer(liveSong)}

              <div className="stage-indicators">
                <button
                  className={hasClickActive(liveSong) ? "indicator on" : "indicator off"}
                  disabled={isStageLocked}
                  type="button"
                  onClick={() => handleLiveToggle("clickEnabled")}
                >
                  CLICK {hasClickActive(liveSong) ? "ON" : "OFF"}
                </button>
                <button
                  className={hasTrackActive(liveSong) ? "indicator on" : "indicator off"}
                  type="button"
                  onClick={() => handleLiveToggle("trackEnabled")}
                  disabled={!liveSong.trackFileId || isStageLocked}
                >
                  TRACK {hasTrackActive(liveSong) ? "ON" : "OFF"}
                </button>
                <span className="indicator route">
                  {channelMode === "normal" ? "TRACK L / CLICK R" : "TRACK R / CLICK L"}
                </span>
              </div>

              {renderStageVolumeControls(liveSong)}

              {renderRehearsalStemControls(liveSong)}

              <div className="stage-progress">
                <div>
                  <strong>{formatDuration(liveDuration ? Math.min(liveElapsed, liveDuration) : liveElapsed)}</strong>
                  <span>
                    {liveDuration
                      ? isLiveTrackEnded
                        ? "Track finalizado"
                        : `Pista ${formatDuration(liveDuration)}`
                      : "Click libre"}
                  </span>
                </div>
                {liveDuration ? (
                  <input
                    disabled={isStageLocked}
                    min={0}
                    max={liveDuration}
                    step={0.1}
                    type="range"
                    value={Math.min(liveElapsed, liveDuration)}
                    onChange={(event) => handleSeekLiveSong(Number(event.target.value))}
                  />
                ) : (
                  <div className="free-click-progress">Metrónomo sin duración final</div>
                )}
              </div>

              <div className="stage-actions">
                <button
                  className="stage-button play"
                  type="button"
                  onClick={handlePlayPauseLiveSong}
                  disabled={!isLivePlaying && !hasAnyPlaybackActive(liveSong, true)}
                >
                  {isLivePlaying ? "PAUSE" : isLivePaused ? "RESUME" : "PLAY"}
                </button>
                <button
                  className="stage-button stop"
                  type="button"
                  onClick={handleStopLiveSong}
                  disabled={!isLivePlaying && !isLivePaused && liveElapsed === 0}
                >
                  STOP
                </button>
                <button
                  className="stage-button previous"
                  type="button"
                  onClick={() => void handleMoveLiveSong(-1)}
                  disabled={liveSongIndex <= 0}
                >
                  PREVIOUS
                </button>
                <button
                  className="stage-button next"
                  type="button"
                  onClick={() => void handleMoveLiveSong(1)}
                  disabled={liveSongIndex >= activePlaybackSongs.length - 1}
                >
                  NEXT
                </button>
              </div>

              <div className="stage-message">
                <strong>
                  {describePlayback(liveSong)}{describeRehearsalTracks(liveSong)}
                </strong>
                <span>{liveStatus}</span>
                {liveError && <span className="form-error">{liveError}</span>}
              </div>

              {renderKeyboardHelp()}
            </div>
          ) : (
            <section className="empty-panel">
              <h2>Sin temas para ensayo</h2>
              <p>Volvé al proyecto y cargá temas para poder ensayar.</p>
            </section>
          )}

          {liveSong && hasTriggerSounds(liveSong) && (
            <aside className="stage-side rehearsal-trigger-side">{renderTriggerSoundControls(liveSong)}</aside>
          )}
        </section>
        {renderSongEditorModal()}
      </main>
    );
  }

  if ((appScreen === "live" || appScreen === "show-rehearsal") && selectedProject && selectedShow) {
    const isShowRehearsal = appScreen === "show-rehearsal";

    return (
      <main
        className={isLiveFullscreen ? "live-stage-shell stage-fullscreen" : "live-stage-shell"}
        ref={liveStageRef}
      >
        <header className="live-stage-header">
          <div>
            <span className="app-kicker">
              {isShowRehearsal ? `Ensayo · ${selectedProject.name}` : selectedProject.name}
            </span>
            <h1>{selectedShow.title}</h1>
            <p>
              {isShowRehearsal ? "Recorrido completo del setlist" : formatShowDate(selectedShow.date)}
            </p>
          </div>
          <div className="live-header-actions">
            <button
              aria-pressed={isStageLocked}
              className={isStageLocked ? "stage-safety-button active" : "secondary-button"}
              type="button"
              onClick={() => setIsStageLocked((currentValue) => !currentValue)}
            >
              Ajustes {isStageLocked ? "bloqueados" : "libres"}
            </button>
            <button
              aria-pressed={keepScreenAwake}
              className={keepScreenAwake ? "stage-safety-button active" : "secondary-button"}
              type="button"
              onClick={handleToggleKeepScreenAwake}
            >
              Pantalla {keepScreenAwake ? (isWakeLockActive ? "encendida" : "ON") : "OFF"}
            </button>
            <button className="secondary-button" type="button" onClick={() => void handleToggleFullscreen()}>
              {isLiveFullscreen ? "Salir pantalla completa" : "Pantalla completa"}
            </button>
            <button className="secondary-button" type="button" onClick={() => void handleCloseLiveView()}>
              Volver al show
            </button>
          </div>
        </header>

        {liveSong ? (
          <section className="live-stage">
            <div className="stage-performance">
              <div className="stage-main">
                <div className="stage-topline">
                  <span className={`stage-state ${liveStageState.toLowerCase()}`}>
                    {liveStageState}
                  </span>
                  <span>
                    Tema {liveSongIndex + 1} de {selectedShowSongs.length}
                  </span>
                </div>

                <div className="live-meter">
                  <div className="live-meter-heading">
                    <h2>{liveSong.title}</h2>
                    {isShowRehearsal && (
                      <button
                        className="secondary-button compact-button"
                        type="button"
                        onClick={() => void handleEditSong(liveSong)}
                      >
                        Editar tema
                      </button>
                    )}
                  </div>
                  <strong>{formatBpm(liveSong.bpm)} BPM</strong>
                  <p>
                    {liveSong.timeSignatureNumerator}/{liveSong.timeSignatureDenominator} · Count-in{" "}
                    {liveSong.countInBars}
                  </p>
                </div>

                {renderClickVisualizer(liveSong)}

                <div className="stage-indicators">
                  <button
                    className={hasClickActive(liveSong) ? "indicator on" : "indicator off"}
                    disabled={isStageLocked}
                    type="button"
                    onClick={() => handleLiveToggle("clickEnabled")}
                  >
                    CLICK {hasClickActive(liveSong) ? "ON" : "OFF"}
                  </button>
                  <button
                    className={hasTrackActive(liveSong) ? "indicator on" : "indicator off"}
                    type="button"
                    onClick={() => handleLiveToggle("trackEnabled")}
                    disabled={!liveSong.trackFileId || isStageLocked}
                  >
                    TRACK {hasTrackActive(liveSong) ? "ON" : "OFF"}
                  </button>
                  <span className="indicator route">
                    {channelMode === "normal" ? "TRACK L / CLICK R" : "TRACK R / CLICK L"}
                  </span>
                </div>

                {renderStageVolumeControls(liveSong)}

                {isShowRehearsal && renderRehearsalStemControls(liveSong)}

                <div className="stage-progress">
                  <div>
                    <strong>{formatDuration(liveDuration ? Math.min(liveElapsed, liveDuration) : liveElapsed)}</strong>
                    <span>
                      {liveDuration
                        ? isLiveTrackEnded
                          ? "Track finalizado"
                          : `Pista ${formatDuration(liveDuration)}`
                        : "Click libre"}
                    </span>
                  </div>
                  {liveDuration ? (
                    <input
                      disabled={isStageLocked}
                      min={0}
                      max={liveDuration}
                      step={0.1}
                      type="range"
                      value={Math.min(liveElapsed, liveDuration)}
                      onChange={(event) => handleSeekLiveSong(Number(event.target.value))}
                    />
                  ) : (
                    <div className="free-click-progress">Metrónomo sin duración final</div>
                  )}
                </div>

                <div className="stage-actions">
                  <button
                    className="stage-button play"
                    type="button"
                    onClick={handlePlayPauseLiveSong}
                    disabled={
                      !isLivePlaying &&
                      !hasAnyPlaybackActive(liveSong, isShowRehearsal)
                    }
                  >
                    {isLivePlaying ? "PAUSE" : isLivePaused ? "RESUME" : "PLAY"}
                  </button>
                  <button
                    className="stage-button stop"
                    type="button"
                    onClick={handleStopLiveSong}
                    disabled={!isLivePlaying && !isLivePaused && liveElapsed === 0}
                  >
                    STOP
                  </button>
                  <button
                    className="stage-button previous"
                    type="button"
                    onClick={() => void handleMoveLiveSong(-1)}
                    disabled={liveSongIndex <= 0}
                  >
                    PREVIOUS
                  </button>
                  <button
                    className="stage-button next"
                    type="button"
                    onClick={() => void handleMoveLiveSong(1)}
                    disabled={liveSongIndex >= selectedShowSongs.length - 1}
                  >
                    NEXT
                  </button>
                </div>

                <aside className="next-song-panel">
                  <span className="section-label">Próxima canción</span>
                  {nextLiveSong ? (
                    <>
                      <strong>{nextLiveSong.title}</strong>
                      <p>
                        {formatBpm(nextLiveSong.bpm)} BPM · {describePlayback(nextLiveSong)}
                        {describeTriggerSounds(nextLiveSong)}
                      </p>
                    </>
                  ) : (
                    <>
                      <strong>Fin del show</strong>
                      <p>No hay más temas en la lista.</p>
                    </>
                  )}
                </aside>

                <div className="stage-message">
                  <strong>
                    {describePlayback(liveSong)}
                    {isShowRehearsal ? describeRehearsalTracks(liveSong) : ""}
                  </strong>
                  {liveSong.trackDuration > 0 && (
                    <span>Duración pista: {formatDuration(liveSong.trackDuration)}</span>
                  )}
                  <span>{liveStatus}</span>
                  {liveError && <span className="form-error">{liveError}</span>}
                </div>

                {renderKeyboardHelp()}
              </div>

              <aside className="stage-side">
                <section className="stage-setlist">
                  <span className="section-label">Setlist</span>
                  <div className="live-setlist-strip">
                    {selectedShowSongs.map((song, index) => (
                      <article
                        className={song.id === liveSong.id ? "live-song-chip active" : "live-song-chip"}
                        key={song.id}
                        ref={song.id === liveSong.id ? activeSetlistItemRef : null}
                      >
                        <span>{index + 1}</span>
                        <div>
                          <strong>{song.title}</strong>
                          <small>
                            {formatBpm(song.bpm)} BPM · {describePlayback(song)}
                            {isShowRehearsal ? describeRehearsalTracks(song) : ""}
                            {describeTriggerSounds(song)}
                          </small>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>

                {renderTriggerSoundControls(liveSong)}
              </aside>
            </div>
          </section>
        ) : (
          <section className="empty-panel">
            <h2>Show sin canciones</h2>
            <p>Volvé y agregá canciones al orden del show.</p>
          </section>
        )}
        {renderSongEditorModal()}
      </main>
    );
  }

  return (
    <main className="app-shell screen-shell">
      <section className="empty-panel">
        <h1>Vista no disponible</h1>
        <p>Volvé al inicio para seguir trabajando con tus proyectos.</p>
        <button type="button" onClick={() => setAppScreen("dashboard")}>
          Ir a proyectos
        </button>
      </section>
    </main>
  );

}
