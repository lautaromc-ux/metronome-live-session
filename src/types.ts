export type TriggerSound = {
  id: string;
  fileName: string;
  duration: number;
  volume: number;
};

export type RehearsalStem = {
  fileId: string;
  fileName: string;
  duration: number;
  enabled: boolean;
  volume: number;
};

export type Song = {
  id: string;
  title: string;
  bpm: number;
  timeSignatureNumerator: number;
  timeSignatureDenominator: number;
  countInBars: number;
  notes: string;
  trackFileId: string;
  trackFileName: string;
  trackDuration: number;
  trackEnabled: boolean;
  triggerSounds: TriggerSound[];
  clickEnabled: boolean;
  clickAccentEnabled: boolean;
  trackVolume: number;
  clickVolume: number;
  rehearsalVoiceTrack: RehearsalStem;
  rehearsalGuitarTrack: RehearsalStem;
};

export type Show = {
  id: string;
  title: string;
  date: string;
  songIds: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
};

export type Project = {
  id: string;
  name: string;
  description: string;
  songs: Song[];
  shows: Show[];
  createdAt: string;
  updatedAt: string;
};
