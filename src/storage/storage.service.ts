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

  async upload(bucket: string, fileName: string, file: Buffer, contentType: string): Promise<string> {
    const { error } = await this.supabase.storage.from(bucket).upload(fileName, file, { contentType, upsert: true });

    if (error) {
      throw new Error(`Storage upload failed: ${error.message}`);
    }

    const {
      data: { publicUrl },
    } = this.supabase.storage.from(bucket).getPublicUrl(fileName);

    return `${publicUrl}?v=${Date.now()}`;
  }
}
