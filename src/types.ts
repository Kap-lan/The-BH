export interface Env {
  DATABASE_URL: string;
  ENCRYPTION_KEY: string;
  PHONE_HASH_KEY?: string;
  SESSION_SECRET: string;
  ADMIN_PASSWORD_HASH: string;
  HOUSE_NAME?: string;
  SMS_MODE?: 'mock' | 'sandbox' | 'live';
  ADMIN_PHONE?: string;
  AT_USERNAME?: string;
  AT_API_KEY?: string;
  AT_SENDER_ID?: string;
  ZRA_VSDC_SANDBOX_URL?: string;
  ZRA_VSDC_SANDBOX_API_KEY?: string;
  ZRA_VSDC_PRODUCTION_URL?: string;
  ZRA_VSDC_PRODUCTION_API_KEY?: string;
  ASSETS: Fetcher;
}

export type PaymentMethod = 'mtn' | 'airtel' | 'cash';
export type PaymentCategory = 'rent' | 'deposit';
export type PaymentStatus = 'pending' | 'confirmed' | 'failed' | 'reversed';

export interface RoomRow {
  id: number;
  room_number: string;
  capacity: number;
  monthly_rent_ngwee: number;
  default_deposit_ngwee: number;
  notes: string | null;
  is_active: boolean;
  occupied_count: number;
}

export interface TenantFinancialRow {
  id: string;
  room_id: number | null;
  room_number: string | null;
  full_name_enc: string | null;
  phone_enc: string | null;
  due_day: number;
  rent_override_ngwee: number | null;
  room_rent_ngwee: number | null;
  move_in_date: string;
  move_out_date: string | null;
  is_active: boolean;
  deleted_at: string | null;
  has_pin: boolean;
  rent_charged_ngwee: number;
  rent_paid_ngwee: number;
  deposit_charged_ngwee: number;
  deposit_paid_ngwee: number;
  deposit_held_ngwee: number;
}
