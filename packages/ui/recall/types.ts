import type {
  RecallPartition,
  RecallPlan,
  RecallReply,
  RecallReplyFailure,
  RecallReplySuccess,
  RecallRequest,
} from '@xh/contracts';
import type { RecallArchiveReadResult } from './archive-files';

export type RecallArchiveReader = (files: readonly File[]) => Promise<RecallArchiveReadResult>;

/**
 * Compatible optional host metadata on `RecallPartition` when an `EXT_IDB` or `SHARED_SQLITE`
 * partition is paired with Desktop Local Core and may require `pairing.grantRecall` before
 * migrating stateful recall preferences/suppressions or managing shared recall.
 */
export interface RecallPartitionPairingHint {
  readonly paired?: boolean;
  readonly recallManagementGranted?: boolean;
  readonly needsRecallGrant?: boolean;
  readonly requiresRecallGrant?: boolean;
  readonly canGrant?: boolean;
  readonly hasManageSettings?: boolean;
  readonly canRequestRecallGrant?: boolean;
}

/**
 * Compatible optional host metadata on `RecallPlan` for `AC-F05-16` crash-before-settle
 * unconfirmed delivery indication (`delivering`).
 */
export interface RecallPlanDeliveryHint {
  readonly unconfirmed?: boolean;
  readonly deliveryUnconfirmed?: boolean;
  readonly deliveryState?: 'delivering' | 'accepted' | 'failed' | null;
  readonly status?: 'delivering' | 'accepted' | 'failed' | null;
}

export type RecallPartitionItem = RecallPartition & RecallPartitionPairingHint;
export type RecallPlanItem = RecallPlan & RecallPlanDeliveryHint;

export type RecallWorkbenchReply =
  | RecallReply
  | RecallReplyFailure
  | (Omit<RecallReplySuccess, 'plan'> & { plan?: RecallPlanItem });

export interface RecallWorkbenchPort {
  partitions(): Promise<readonly RecallPartitionItem[]>;
  run(request: RecallRequest): Promise<RecallWorkbenchReply>;
  grant(partitionId: string): Promise<boolean>;
  requestPermission(): Promise<boolean>;
  subscribe?(listener: () => void): () => void;
}

export interface RecallWorkbenchProps {
  port: RecallWorkbenchPort;
  readArchive?: RecallArchiveReader;
  notice?: string | null;
  onDismissNotice?: () => void;
}
