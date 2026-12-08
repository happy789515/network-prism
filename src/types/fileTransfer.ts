export type TransferTransport = 'agent' | 'sftp' | 'demo';

export type TransferDirection = 'upload' | 'download';

export type TransferStatus =
  | 'queued'
  | 'transferring'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type FileConflictPolicy = 'overwrite' | 'rename';

export type LocalDriveKind = 'drive' | 'home' | 'downloads' | 'desktop' | 'documents';

export interface LocalDriveDto {
  label: string;
  path: string;
  kind: LocalDriveKind;
}

export interface LocalDirListingDto {
  currentPath: string;
  parentPath: string | null;
  separator: '/' | '\\';
  drives: LocalDriveDto[];
  entries: RemoteFileEntryDto[];
}

export type TransferViewMode = 'dual' | 'remote';

export type TransferPaneSide = 'local' | 'remote';

export type UiConflictPolicy = FileConflictPolicy | 'skip';

export interface RemoteFileEntryDto {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modifiedMs: number | null;
  readonly: boolean;
  permissions?: string | null;
}

export interface RemoteDirListingDto {
  hostId: string;
  transport: TransferTransport;
  currentPath: string;
  parentPath: string | null;
  separator: '/' | '\\';
  entries: RemoteFileEntryDto[];
}

export interface TransferJobDto {
  transferId: string;
  hostId: string;
  hostLabel: string;
  transport: TransferTransport;
  direction: TransferDirection;
  fileName: string;
  localPath: string;
  remotePath: string;
  totalBytes: number;
  transferredBytes: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  status: TransferStatus;
  error: string | null;
  sha256: string | null;
  startedAtMs: number;
  updatedAtMs: number;
}
