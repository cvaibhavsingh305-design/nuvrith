
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const PHOTO_BUCKET = "enquiry-photos";
const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 7 * 1024 * 1024;
const MAX_MULTIPART_REQUEST_BYTES = MAX_PHOTOS * MAX_PHOTO_BYTES + 1024 * 1024;
const MAX_JSON_REQUEST_BYTES = 1024 * 1024;
const SIGNED_URL_SECONDS = 60 * 60;
const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

type PhotoInput = {
  bytes: Uint8Array;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
};

const respond = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });

async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function validUUID(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function safeOriginalName(name: string): string {
  const cleaned = name
    .replaceAll("\\", "/")
    .split("/")
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();

  return (cleaned || "photo").slice(0, 255);
}

function detectImageMime(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }

  return null;
}

async function validatePhotos(files: File[]): Promise<PhotoInput[]> {
  if (files.length > MAX_PHOTOS) {
    throw new Error(`A maximum of ${MAX_PHOTOS} photos is allowed`);
  }

  const validated: PhotoInput[] = [];

  for (const file of files) {
    if (file.size <= 0 || file.size > MAX_PHOTO_BYTES) {
      throw new Error("Each photo must be between 1 byte and 7 MB");
    }

    if (!ALLOWED_MIME_TYPES.includes(file.type)) {
      throw new Error("Only JPEG, PNG and WebP photos are allowed");
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const detectedMime = detectImageMime(bytes);

    if (!detectedMime || detectedMime !== file.type) {
      throw new Error("A photo's file content does not match its image type");
    }

    validated.push({
      bytes,
      mimeType: detectedMime,
      originalName: safeOriginalName(file.name),
      sizeBytes: bytes.byteLength,
    });
  }

  return validated;
}

function createAdminClient(supabaseUrl: string) {
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!serviceRoleKey) {
    throw new Error("Server service-role configuration is missing");
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

async function removeStoredObjects(
  adminDb: ReturnType<typeof createClient>,
  paths: string[],
) {
  if (paths.length === 0) return;

  const { error } = await adminDb.storage
    .from(PHOTO_BUCKET)
    .remove(paths);

  if (error) {
    console.error("Photo cleanup failed:", error.message);
  }
}

async function attachPhotos(
  adminDb: ReturnType<typeof createClient>,
  enquiryId: string,
  photos: PhotoInput[],
) {
  const uploadedPaths: string[] = [];
  const photoRows: {
    enquiry_id: string;
    storage_path: string;
    original_name: string;
    mime_type: string;
    size_bytes: number;
  }[] = [];

  try {
    for (const photo of photos) {
      const extension = photo.mimeType === "image/jpeg"
        ? "jpg"
        : photo.mimeType === "image/png"
        ? "png"
        : "webp";

      const storagePath =
        `${enquiryId}/${crypto.randomUUID()}.${extension}`;

      const { error: uploadError } = await adminDb.storage
        .from(PHOTO_BUCKET)
        .upload(storagePath, photo.bytes, {
          contentType: photo.mimeType,
          cacheControl: "3600",
          upsert: false,
        });

      if (uploadError) {
        throw new Error(`Photo upload failed: ${uploadError.message}`);
      }

      uploadedPaths.push(storagePath);

      photoRows.push({
        enquiry_id: enquiryId,
        storage_path: storagePath,
        original_name: photo.originalName,
        mime_type: photo.mimeType,
        size_bytes: photo.sizeBytes,
      });
    }

    const { error: insertError } = await adminDb
      .from("enquiry_photos")
      .insert(photoRows);

    if (insertError) {
      throw new Error(`Photo record save failed: ${insertError.message}`);
    }

    return photoRows;
  } catch (error) {
    await removeStoredObjects(adminDb, uploadedPaths);
    throw error;
  }
}

async function photosWithSignedUrls(
  adminDb: ReturnType<typeof createClient>,
  enquiryIds: string[],
) {
  if (enquiryIds.length === 0) return [];

  const { data, error } = await adminDb
    .from("enquiry_photos")
    .select(
      "id, enquiry_id, original_name, mime_type, size_bytes, storage_path, created_at",
    )
    .in("enquiry_id", enquiryIds)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Photo lookup failed: ${error.message}`);
  }

  const results = [];

  for (const photo of data ?? []) {
    const { data: signed, error: signedError } = await adminDb.storage
      .from(PHOTO_BUCKET)
      .createSignedUrl(photo.storage_path, SIGNED_URL_SECONDS);

    if (signedError || !signed?.signedUrl) {
      console.error(
        "Photo signed URL creation failed:",
        signedError?.message,
      );
      continue;
    }

    results.push({
      id: photo.id,
      enquiry_id: photo.enquiry_id,
      original_name: photo.original_name,
      mime_type: photo.mime_type,
      size_bytes: photo.size_bytes,
      created_at: photo.created_at,
      signed_url: signed.signedUrl,
    });
  }

  return results;
}

async function readRequestBodyLimited(
  req: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = Number(req.headers.get("content-length") || "0");

  if (contentLength > maxBytes) {
    throw new Error("REQUEST_TOO_LARGE");
  }

  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;

      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error("REQUEST_TOO_LARGE");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return body;
}

async function parseRequest(req: Request) {
  const contentType = req.headers.get("content-type") || "";
  const isMultipart = contentType.toLowerCase().includes("multipart/form-data");
  const maxBytes = isMultipart
    ? MAX_MULTIPART_REQUEST_BYTES
    : MAX_JSON_REQUEST_BYTES;

  const rawBody = await readRequestBodyLimited(req, maxBytes);

  const replayRequest = new Request(req.url, {
    method: "POST",
    headers: req.headers,
    body: rawBody,
  });

  if (isMultipart) {
    const form = await replayRequest.formData();
    const body: Record<string, unknown> = {};
    const photos: File[] = [];

    for (const [key, value] of form.entries()) {
      if (key === "photos") {
        if (!(value instanceof File)) {
          throw new Error("Photo fields must contain files");
        }
        photos.push(value);
        continue;
      }

      if (typeof value === "string") {
        body[key] = value;
      }
    }

    return { body, photos };
  }

  const parsed: unknown = await replayRequest.json();

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }

  return {
    body: parsed as Record<string, unknown>,
    photos: [] as File[],
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond({ error: "Method not allowed" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");

    if (!supabaseUrl || !anonKey) {
      return respond({ error: "Server configuration missing" }, 500);
    }

    let parsed: Awaited<ReturnType<typeof parseRequest>>;

    try {
      parsed = await parseRequest(req);
    } catch (error) {
      if (error instanceof Error && error.message === "REQUEST_TOO_LARGE") {
        return respond({ error: "Request is too large" }, 413);
      }

      return respond({ error: "Invalid request body or form data" }, 400);
    }

    const { body, photos: photoFiles } = parsed;
    const action = body.action;

    if (photoFiles.length > 0 && action !== "submit") {
      return respond({ error: "Photos are only accepted with submit" }, 400);
    }

    const authorization = req.headers.get("Authorization");
    const bearer = authorization?.replace(/^Bearer\s+/i, "") || "";
    const apiKey = req.headers.get("apikey") || "";

    const isPublicKey =
      !bearer || bearer === anonKey || bearer === apiKey;

    let userId: string | null = null;
    let userClient: ReturnType<typeof createClient> | null = null;

    if (!isPublicKey) {
      if (bearer.split(".").length !== 3) {
        return respond({ error: "Invalid authentication" }, 401);
      }

      userClient = createClient(supabaseUrl, anonKey, {
        global: {
          headers: { Authorization: `Bearer ${bearer}` },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });

      const {
        data: { user },
        error,
      } = await userClient.auth.getUser();

      if (error || !user) {
        return respond({ error: "Invalid or expired login" }, 401);
      }

      userId = user.id;
    }

    // ACTION 1: Submit guest or registered customer enquiry.
    if (action === "submit") {
      const customerName =
        typeof body.customer_name === "string"
          ? body.customer_name.trim()
          : "";

      const phone =
        typeof body.phone === "string" ? body.phone.trim() : "";

      const email =
        typeof body.email === "string" ? body.email.trim() : "";

      const message =
        typeof body.message === "string" ? body.message.trim() : "";

      const serviceId = body.service_id || null;

      if (!customerName || !phone) {
        return respond({
          error: "Customer name and phone are required",
        }, 400);
      }

      if (
        customerName.length > 150 ||
        phone.length > 30 ||
        email.length > 254 ||
        message.length > 5000
      ) {
        return respond({ error: "Input is too long" }, 400);
      }

      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return respond({ error: "Invalid email address" }, 400);
      }

      if (serviceId !== null && !validUUID(serviceId)) {
        return respond({ error: "Invalid service ID" }, 400);
      }

      let validatedPhotos: PhotoInput[];

      try {
        validatedPhotos = await validatePhotos(photoFiles);
      } catch (error) {
        return respond({
          error: error instanceof Error ? error.message : "Invalid photos",
        }, 400);
      }

      let adminDb: ReturnType<typeof createClient> | null = null;

      if (validatedPhotos.length > 0) {
        try {
          adminDb = createAdminClient(supabaseUrl);
        } catch {
          return respond({
            error: "Photo upload is not configured on the server",
          }, 500);
        }
      }

      let guestToken: string | null = null;
      let guestHash: string | null = null;

      if (!userId) {
        const random = crypto.getRandomValues(new Uint8Array(32));

        guestToken = Array.from(random)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");

        guestHash = await hashToken(guestToken);
      }

      const db = userClient ||
        createClient(supabaseUrl, anonKey, {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
          },
        });

      const enquiryPayload = {
        customer_id: userId,
        service_id: serviceId,
        customer_name: customerName,
        phone,
        email: email || null,
        message: message || null,
        guest_access_token_hash: guestHash,
      };

      let enquiryId: string | null = null;
      let enquiryData: unknown = null;

      if (userId) {
        const { data, error } = await db
          .from("enquiries")
          .insert(enquiryPayload)
          .select("id, status, created_at")
          .single();

        if (error) {
          console.error("Customer enquiry submission failed:", error.message);
          return respond({ error: "Unable to submit enquiry" }, 400);
        }

        enquiryId = data.id;
        enquiryData = data;
      } else {
        const { error } = await db
          .from("enquiries")
          .insert(enquiryPayload);

        if (error) {
          console.error("Guest enquiry submission failed:", error.message);
          return respond({ error: "Unable to submit enquiry" }, 400);
        }

        if (validatedPhotos.length > 0 && adminDb) {
          const { data, error: lookupError } = await adminDb
            .from("enquiries")
            .select("id, status, created_at")
            .eq("guest_access_token_hash", guestHash)
            .is("customer_id", null)
            .single();

          if (lookupError || !data) {
            console.error(
              "New guest enquiry lookup failed:",
              lookupError?.message,
            );

            return respond({
              error: "Enquiry was submitted, but its photos could not be attached",
              guest_access_token: guestToken,
            }, 500);
          }

          enquiryId = data.id;
          enquiryData = data;
        }
      }

      if (validatedPhotos.length > 0 && adminDb && enquiryId) {
        try {
          await attachPhotos(adminDb, enquiryId, validatedPhotos);
        } catch (error) {
          console.error(
            "Enquiry photo attachment failed:",
            error instanceof Error ? error.message : error,
          );

          const { error: deleteError } = await adminDb
            .from("enquiries")
            .delete()
            .eq("id", enquiryId);

          if (deleteError) {
            console.error(
              "Failed to roll back enquiry after photo error:",
              deleteError.message,
            );
          }

          return respond({
            error: "Photo upload failed. Please try submitting again.",
          }, 500);
        }
      }

      if (userId) {
        if (validatedPhotos.length > 0 && adminDb && enquiryId) {
          const signedPhotos = await photosWithSignedUrls(adminDb, [enquiryId]);

          return respond({
            success: true,
            message: "Enquiry submitted successfully",
            enquiry: enquiryData,
            photos: signedPhotos,
          }, 201);
        }

        return respond({
          success: true,
          message: "Enquiry submitted successfully",
          enquiry: enquiryData,
        }, 201);
      }

      if (validatedPhotos.length > 0 && adminDb && enquiryId) {
        const signedPhotos = await photosWithSignedUrls(adminDb, [enquiryId]);

        return respond({
          success: true,
          message: "Enquiry submitted successfully",
          guest_access_token: guestToken,
          enquiry: enquiryData,
          photos: signedPhotos,
        }, 201);
      }

      return respond({
        success: true,
        message: "Enquiry submitted successfully",
        guest_access_token: guestToken,
      }, 201);
    }

    // ACTION 2: Retrieve guest enquiry using private token.
    if (action === "get_guest") {
      const token = body.guest_access_token;

      if (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) {
        return respond({ error: "Invalid access token" }, 400);
      }

      let adminDb: ReturnType<typeof createClient>;

      try {
        adminDb = createAdminClient(supabaseUrl);
      } catch {
        return respond({
          error: "Guest retrieval is not configured",
        }, 500);
      }

      const tokenHash = await hashToken(token);

      const { data, error } = await adminDb
        .from("enquiries")
        .select(
          "id, customer_name, service_id, message, status, created_at",
        )
        .eq("guest_access_token_hash", tokenHash)
        .is("customer_id", null)
        .maybeSingle();

      if (error) {
        console.error("Guest lookup failed:", error.message);
        return respond({ error: "Unable to retrieve enquiry" }, 500);
      }

      if (!data) {
        return respond({
          error: "Enquiry not found or invalid token",
        }, 404);
      }

      const guestPhotos = await photosWithSignedUrls(adminDb, [data.id]);

      return respond({
        success: true,
        enquiry: data,
        photos: guestPhotos,
      });
    }

    // ACTION 3: Retrieve enquiries for logged-in customer.
    if (action === "list_mine") {
      if (!userId || !userClient) {
        return respond({ error: "Customer login required" }, 401);
      }

      const { data, error } = await userClient
        .from("enquiries")
        .select(
          "id, service_id, customer_name, phone, email, message, status, created_at",
        )
        .eq("customer_id", userId)
        .order("created_at", { ascending: false });

      if (error) {
        console.error("Customer enquiry lookup failed:", error.message);
        return respond({ error: "Unable to retrieve enquiries" }, 400);
      }

      const enquiryIds = (data ?? []).map((item) => item.id);
      let customerPhotos: unknown[] = [];

      if (enquiryIds.length > 0) {
        try {
          const adminDb = createAdminClient(supabaseUrl);
          customerPhotos = await photosWithSignedUrls(adminDb, enquiryIds);
        } catch (error) {
          console.error(
            "Customer photo retrieval failed:",
            error instanceof Error ? error.message : error,
          );
        }
      }

      return respond({
        success: true,
        enquiries: data,
        photos: customerPhotos,
      });
    }

    return respond({
      error: "Unknown action",
      allowed_actions: ["submit", "get_guest", "list_mine"],
    }, 400);
  } catch (error) {
    console.error("Function error:", error);

    return respond({
      error: "Internal server error",
    }, 500);
  }
});
