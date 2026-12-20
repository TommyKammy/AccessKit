import type { Pool, PoolClient } from 'pg';

export type Queryable = Pool | PoolClient;

export interface TicketRow {
  id: string;
  tenant_id: string;
  assignee_id: string | null;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  title: string;
  description: string;
  customer_email: string;
  internal_note: string | null;
  compliance_hold_code: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface TicketCommentRow {
  id: string;
  tenant_id: string;
  ticket_id: string;
  author_id: string;
  is_internal: boolean;
  body: string;
  created_at: Date;
}
