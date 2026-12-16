import type { AppSettings } from '../types/cahier';

export const SUPER_ADMIN_EMAIL = 'adilouakrim26@gmail.com';
export const ADMIN_MODEL_VERSION = '1.9';

export function isSuperAdminUser(
  user: { email?: string | null; emailVerified?: boolean } | null | undefined
): boolean {
  return Boolean(
    user &&
      user.emailVerified === true &&
      typeof user.email === 'string' &&
      user.email.trim().toLowerCase() === SUPER_ADMIN_EMAIL
  );
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  announcement: '',
  maintenanceMode: false,
  maintenanceMessage:
    'التطبيق فصيانة سريعة دابا باش نحسنو الخدمة. رجع بعد شوية، شكرا.',
  allowNewRooms: true,
  allowUploads: true,
  updatedBy: '',
};
