import { api } from '../services/api';

/**
 * Downloads a protected endpoint through the authenticated Axios client so the
 * Bearer token header is sent (unlike window.open) without exposing tokens in URLs.
 */
export async function downloadAuthenticatedFile(
  endpoint: string,
  params: Record<string, string | undefined>,
  fallbackFilename: string
): Promise<void> {
  try {
    const res = await api.get(endpoint, {
      params,
      responseType: 'blob'
    });

    const disposition = res.headers?.['content-disposition'] as string | undefined;
    const match = disposition?.match(/filename="?([^"]+)"?/i);
    const filename = match?.[1] || fallbackFilename;

    const blobUrl = window.URL.createObjectURL(res.data);
    try {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      window.URL.revokeObjectURL(blobUrl);
    }
  } catch (err: any) {
    let message = err?.message || 'Failed to download file.';
    const blob = err?.response?.data;
    if (blob instanceof Blob) {
      try {
        const text = await blob.text();
        const parsed = JSON.parse(text);
        if (parsed?.message) message = parsed.message;
      } catch {
        // Ignore non-JSON error blobs
      }
    }
    throw new Error(message);
  }
}
