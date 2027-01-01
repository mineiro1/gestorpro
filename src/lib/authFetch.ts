import { supabase } from './supabase';

/**
 * Returns HTTP headers including the current user's Supabase JWT Bearer token
 * so protected backend API routes can cryptographically verify the caller.
 */
export async function getAuthHeaders(
  extraHeaders: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extraHeaders };
  try {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // Keep extraHeaders only when session cannot be read
  }
  return headers;
}
