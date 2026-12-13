import { useEffect } from 'react';
import { notify } from '../store/useNotificationStore';

/** Errors share one dismissible notification surface throughout the app. */
export function ErrorMessage({ message }: { message: string | null; className?: string }) {
  useEffect(() => { if (message) notify(message, 'error'); }, [message]);
  return null;
}
