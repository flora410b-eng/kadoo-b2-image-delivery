
// =====================================================
// KADOO IMAGE DELIVERY WORKER
// Backblaze B2 Private Bucket + Cloudflare Delivery Cache
// Based on official Backblaze Cloudflare B2 sample.
// =====================================================

import { AwsClient } from 'aws4fetch';

const UNSIGNABLE_HEADERS = new Set([
  'x-forwarded-proto',
  'x-real-ip',
  'accept-encoding',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
]);

const RANGE_RETRY_ATTEMPTS = 3;
const BROWSER_CACHE_SECONDS = 86400;
const CLOUDFLARE_CACHE_SECONDS = 2592000;

// =====================================================
// ERROR RESPONSE
// =====================================================

function errorResponse(message, status = 500) {
  return new Response(message, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// =====================================================
// FILTER HEADERS
// =====================================================

function filterHeaders(sourceHeaders, env) {
  let allowedHeaders = null;

  if (Array.isArray(env.ALLOWED_HEADERS)) {
    allowedHeaders = new Set(
      env.ALLOWED_HEADERS.map((name) =>
        String(name).toLowerCase().trim()
      )
    );
  } else if (
    typeof env.ALLOWED_HEADERS === 'string' &&
    env.ALLOWED_HEADERS.trim()
  ) {
    allowedHeaders = new Set(
      env.ALLOWED_HEADERS.split(',').map((name) =>
        name.toLowerCase().trim()
      )
    );
  }

  const filtered = new Headers();

  for (const [rawName, value] of sourceHeaders.entries()) {
    const name = rawName.toLowerCase();

    if (UNSIGNABLE_HEADERS.has(name)) continue;
    if (name.startsWith('cf-')) continue;
    if (allowedHeaders && !allowedHeaders.has(name)) continue;

    filtered.set(name, value);
  }

  return filtered;
}

// =====================================================
// BUCKET LIST DETECTION
// =====================================================

function isListBucketRequest(bucketName, path) {
  const segments = path.split('/').filter(Boolean);

  if (bucketName === '$path') {
    return segments.length < 2;
  }

  return path.length === 0;
}

// =====================================================
// HEAD RESPONSE
// =====================================================

function createHeadResponse(response) {
  return new Response(null, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

// =====================================================
// IMAGE CACHE POLICY
// =====================================================

function applyImageCachePolicy(response, allowCache = false) {
  const headers = new Headers(response.headers);

  const contentType = (
    headers.get('content-type') || ''
  ).toLowerCase();

  const isCacheableImage =
    allowCache &&
    response.status === 200 &&
    contentType.startsWith('image/') &&
    !headers.has('set-cookie') &&
    !headers.has('content-range');

  if (isCacheableImage) {
    headers.set(
      'Cache-Control',
      `public, max-age=${BROWSER_CACHE_SECONDS}, immutable`
    );

    headers.set(
      'CDN-Cache-Control',
      `public, max-age=${CLOUDFLARE_CACHE_SECONDS}`
    );

    headers.set(
      'Cloudflare-CDN-Cache-Control',
      `public, max-age=${CLOUDFLARE_CACHE_SECONDS}`
    );
  } else {
    headers.set('Cache-Control', 'no-store');
    headers.delete('CDN-Cache-Control');
    headers.delete('Cloudflare-CDN-Cache-Control');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// =====================================================
// SIGNATURE DIAGNOSTICS
// =====================================================

function getCredentialScope(authorization) {
  const match = authorization.match(
    /Credential=[^/]+\/([^,]+)/
  );

  return match ? match[1] : 'NOT_FOUND';
}

function getSignedHeaders(authorization) {
  const match = authorization.match(
    /SignedHeaders=([^,]+)/
  );

  return match ? match[1] : 'NOT_FOUND';
}

async function logUpstreamResponse(response, signedRequest, region) {
  const signedUrl = new URL(signedRequest.url);

  const authorization =
    signedRequest.headers.get('authorization') || '';

  // Never log credentials or the complete signature.

  console.log(
    '[KADOO SIG DIAGNOSTICS]',
    JSON.stringify({
      host: signedUrl.host,
      path: signedUrl.pathname,
      method: signedRequest.method,
      configuredRegion: region,
      credentialScope: getCredentialScope(authorization),
      signedHeaders: getSignedHeaders(authorization),
      hasPayloadHash: signedRequest.headers.has(
        'x-amz-content-sha256'
      ),
      hasDate: signedRequest.headers.has('x-amz-date'),
    })
  );

  console.log(
    '[KADOO B2 UPSTREAM]',
    JSON.stringify({
      status: response.status,
      requestId:
        response.headers.get('x-amz-request-id') || 'N/A',
      contentType:
        response.headers.get('content-type') || 'N/A',
    })
  );

  if (!response.ok) {
    try {
      const body = await response.clone().text();

      console.error(
        '[KADOO B2 ERROR BODY]',
        body.slice(0, 1200)
      );
    } catch (error) {
      console.error(
        '[KADOO B2 ERROR BODY READ FAILED]',
        error.message
      );
    }
  }
}

// =====================================================
// MAIN WORKER
// =====================================================

export default {
  async fetch(request, env) {
    try {

      // -------------------------------------------------
      // 1. METHOD VALIDATION
      // -------------------------------------------------

      if (
        request.method !== 'GET' &&
        request.method !== 'HEAD'
      ) {
        return errorResponse(
          'Method Not Allowed',
          405
        );
      }

      // -------------------------------------------------
      // 2. ENVIRONMENT VALIDATION
      // -------------------------------------------------

      const accessKeyId = String(
        env.B2_APPLICATION_KEY_ID || ''
      ).trim();

      const secretAccessKey = String(
        env.B2_APPLICATION_KEY || ''
      ).trim();

      const endpoint = String(
        env.B2_ENDPOINT || ''
      )
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .toLowerCase();

      const bucketName = String(
        env.BUCKET_NAME || ''
      ).trim();

      const endpointMatch = endpoint.match(
        /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i
      );

      if (
        !accessKeyId ||
        !secretAccessKey ||
        !endpointMatch ||
        !bucketName
      ) {
        console.error(
          '[KADOO CONFIG ERROR]',
          JSON.stringify({
            hasAccessKeyId: Boolean(accessKeyId),
            hasApplicationKey: Boolean(secretAccessKey),
            endpointValid: Boolean(endpointMatch),
            hasBucketName: Boolean(bucketName),
          })
        );

        return errorResponse(
          'Worker configuration is incomplete or invalid',
          500
        );
      }

      // -------------------------------------------------
      // 3. EXPLICIT BACKBLAZE REGION
      // -------------------------------------------------

      const region = endpointMatch[1];

      // Expected for Kadoo:
      // us-east-005

      // -------------------------------------------------
      // 4. UPSTREAM URL
      // -------------------------------------------------

      const upstreamUrl = new URL(request.url);

      upstreamUrl.protocol = 'https:';
      upstreamUrl.port = '443';

      // Preserve exact encoded object path.

      const objectPath = upstreamUrl.pathname.replace(
        /^\/+|\/+$/g,
        ''
      );

      if (
        isListBucketRequest(
          bucketName,
          objectPath
        ) &&
        String(env.ALLOW_LIST_BUCKET).toLowerCase() !== 'true'
      ) {
        return errorResponse(
          'Not Found',
          404
        );
      }

      const rcloneDownload =
        String(env.RCLONE_DOWNLOAD).toLowerCase() === 'true';

      // -------------------------------------------------
      // 5. B2 HOST ROUTING
      // -------------------------------------------------

      switch (bucketName) {

        case '$path':

          upstreamUrl.hostname = endpoint;

          break;

        case '$host': {

          const incomingHostLabel =
            new URL(request.url).hostname.split('.')[0];

          if (!incomingHostLabel) {
            return errorResponse(
              'Unable to determine bucket from hostname',
              400
            );
          }

          upstreamUrl.hostname =
            `${incomingHostLabel}.${endpoint}`;

          break;
        }

        default:

          upstreamUrl.hostname =
            `${bucketName}.${endpoint}`;

          break;
      }

      // -------------------------------------------------
      // 6. RCLONE PATH HANDLING
      // -------------------------------------------------

      if (rcloneDownload) {

        if (bucketName === '$path') {

          upstreamUrl.pathname =
            objectPath.replace(/^file\//, '');

        } else {

          upstreamUrl.pathname =
            objectPath.replace(/^file\/[^/]+\//, '');
        }
      }

      // -------------------------------------------------
      // 7. S3 AUTHENTICATION
      // -------------------------------------------------

      const client = new AwsClient({

        accessKeyId,

        secretAccessKey,

        service: 's3',

        region,

        retries: 0,

      });

      const requestHeaders = filterHeaders(
        request.headers,
        env
      );

      const originalMethod = request.method;

      // -------------------------------------------------
      // 8. SIGN REQUEST
      // -------------------------------------------------

      // Sign HEAD as GET, matching official Backblaze behavior.

      const signedRequest = await client.sign(
        upstreamUrl.toString(),
        {
          method: 'GET',
          headers: requestHeaders,
        }
      );

      // -------------------------------------------------
      // 9. RANGE REQUEST HANDLING
      // -------------------------------------------------

      if (signedRequest.headers.has('range')) {

        let attempts = RANGE_RETRY_ATTEMPTS;

        let response;

        do {

          const controller = new AbortController();

          response = await fetch(
            signedRequest.url,
            {
              method: signedRequest.method,
              headers: signedRequest.headers,
              signal: controller.signal,
            }
          );

          if (response.headers.has('content-range')) {

            if (attempts < RANGE_RETRY_ATTEMPTS) {
              console.log(
                '[KADOO B2] Range retry succeeded'
              );
            }

            break;

          }

          if (!response.ok) break;

          attempts--;

          console.error(
            '[KADOO B2] Missing content-range; retries left:',
            attempts
          );

          if (attempts > 0) {
            controller.abort();
          }

        } while (attempts > 0);

        await logUpstreamResponse(
          response,
          signedRequest,
          region
        );

        if (originalMethod === 'HEAD') {
          return applyImageCachePolicy(
            createHeadResponse(response),
            false
          );
        }

        return applyImageCachePolicy(
          response,
          false
        );
      }

      // -------------------------------------------------
      // 10. FETCH FROM BACKBLAZE
      // -------------------------------------------------

      // Send the signed request exactly once.

      const response = await fetch(signedRequest);

      await logUpstreamResponse(
        response,
        signedRequest,
        region
      );

      // -------------------------------------------------
      // 11. HEAD RESPONSE
      // -------------------------------------------------

      if (originalMethod === 'HEAD') {
        return applyImageCachePolicy(
          createHeadResponse(response),
          false
        );
      }

      // -------------------------------------------------
      // 12. IMAGE DELIVERY + CACHE
      // -------------------------------------------------

      return applyImageCachePolicy(
        response,
        true
      );

    } catch (error) {

      // Never log secrets or Authorization headers.

      console.error(
        '[KADOO B2 WORKER ERROR]',
        error?.message || 'Unknown error'
      );

      return errorResponse(
        'Image delivery failed',
        502
      );
    }
  },
};
