import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

@Injectable()
export class StorageService implements OnModuleInit {
  private supabase: SupabaseClient;
  private origin: string;

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    const url = this.config.getOrThrow<string>('SUPABASE_URL');
    const key = this.config.getOrThrow<string>('SUPABASE_SECRET_KEY');
    this.supabase = createClient(url, key);
    this.origin = new URL(url).origin;
  }

  /**
   * True when `candidate` is a public object URL served from our own Supabase
   * storage (any bucket). Used to short-circuit re-hosting: pulling a URL into
   * our bucket only makes sense for third-party CDNs — re-hosting one of our
   * own URLs just creates a duplicate copy (and a duplicate gallery row).
   */
  isOwnObjectUrl(candidate: string): boolean {
    try {
      const u = new URL(candidate);
      return u.origin === this.origin && u.pathname.startsWith('/storage/v1/object/public/');
    } catch {
      return false;
    }
  }

  /**
   * Mint a single-use signed upload URL for direct browser→Supabase upload.
   * Returns the full URL the client can PUT the file body to.
   */
  async createSignedUploadUrl(bucket: string, fileName: string): Promise<{ signedUrl: string; path: string }> {
    const { data, error } = await this.supabase.storage.from(bucket).createSignedUploadUrl(fileName);
    if (error || !data) {
      throw new Error(`Signed upload URL failed: ${error?.message ?? 'no data'}`);
    }
    return { signedUrl: data.signedUrl, path: data.path };
  }

  /** Public URL for an object (no cache-busting param — caller appends if needed). */
  publicUrl(bucket: string, fileName: string): string {
    const {
      data: { publicUrl },
    } = this.supabase.storage.from(bucket).getPublicUrl(fileName);
    return publicUrl;
  }

  async upload(bucket: string, fileName: string, file: Buffer, contentType: string): Promise<string> {
    // Cache for a year: callers append ?v=<timestamp> to the returned URL, so a
    // re-upload to the same path gets a new URL and never serves stale.
    const { error } = await this.supabase.storage
      .from(bucket)
      .upload(fileName, file, { contentType, upsert: true, cacheControl: '31536000' });

    if (error) {
      throw new Error(`Storage upload failed: ${error.message}`);
    }

    const {
      data: { publicUrl },
    } = this.supabase.storage.from(bucket).getPublicUrl(fileName);

    return `${publicUrl}?v=${Date.now()}`;
  }
}
