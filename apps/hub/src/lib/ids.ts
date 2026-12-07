import { ulid } from "ulid";
export type IdPrefix =
  | "job"
  | "prn"
  | "usr"
  | "nod"
  | "key"
  | "rol"
  | "mpf"
  | "tgt"
  | "whk"
  | "evt"
  | "att"
  | "chg"
  | "act"
  | "aud"
  | "drf"
  | "npt"
  | "dlv"
  | "bat";
export const newId = (prefix: IdPrefix) => `${prefix}_${ulid()}`;
/** short job id (8 chars) for {{job.id}} */
export const shortJobId = (jobId: string) => jobId.slice(-8);
export const nowIso = () => new Date().toISOString();
