
//
// KADOO IMAGE DELIVERY WORKER
// Backblaze B2 Private Bucket
// Cloudflare Workers Cache
//
// Adapted from:
// https://github.com/backblaze-b2-samples/cloudflare-b2
//

import { AwsClient } from 'aws4fetch';

// =====================================================
// CONFIGURATION
// =====================================================

const UNSIGNABLE_HEADERS = [
    'x-forwarded-proto',
    'x-real-ip',
    'accept-encoding',
    'if-match',
    'if-modified-since',
    'if-none-match',
    'if-range',
    'if-unmodified-since',
];

// B2 requires HTTPS on port 443
const HTTPS_PROTOCOL = "https:";
const HTTPS_PORT = "443";

// Range request retries
const RANGE_RETRY_ATTEMPTS = 3;

// Cache durations
const BROWSER_CACHE_SECONDS = 86400;
const CLOUDFLARE_CACHE_SECONDS = 2592000;

// =====================================================
// HEADER FILTER
// =====================================================

function filterHeaders(headers, env) {

    return new Headers(
        Array.from(headers.entries())
            .filter(pair => !(
                UNSIGNABLE_HEADERS.includes(pair[0]) ||
                pair[0].startsWith('cf-') ||
                (
                    'ALLOWED_HEADERS' in env &&
                    !env['ALLOWED_HEADERS'].includes(pair[0])
                )
            ))
    );
}

// =====================================================
// HEAD RESPONSE
// =====================================================

function createHeadResponse(response) {

    return new Response(null, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText
    });
}

// =====================================================
// CLOUDFLARE IMAGE CACHE POLICY
// =====================================================

function applyImageCachePolicy(response, allowCache = false) {

    const headers = new Headers(response.headers);

    const contentType = (
        headers.get("content-type") || ""
    ).toLowerCase();

    const isCacheableImage =
        allowCache &&
        response.status === 200 &&
        contentType.startsWith("image/") &&
        !headers.has("set-cookie") &&
        !headers.has("content-range");

    if (isCacheableImage) {

        // Browser cache: 24 hours
        headers.set(
            "Cache-Control",
            `public, max-age=${BROWSER_CACHE_SECONDS}, immutable`
        );

        // Cloudflare edge cache: 30 days
        // This header is consumed by Cloudflare
        // and is not exposed to the browser.

        headers.set(
            "Cloudflare-CDN-Cache-Control",
            `public, max-age=${CLOUDFLARE_CACHE_SECONDS}`
        );

    } else {

        // Never cache errors, partial responses or HEAD responses
        headers.set(
            "Cache-Control",
            "no-store"
        );

        headers.delete(
            "Cloudflare-CDN-Cache-Control"
        );
    }

    return new Response(response.body, {

        status: response.status,

        statusText: response.statusText,

        headers
    });
}

// =====================================================
// BUCKET LIST REQUEST DETECTION
// =====================================================

function isListBucketRequest(env, path) {

    const pathSegments = path.split('/');

    return (
        env['BUCKET_NAME'] === "$path" &&
        pathSegments.length < 2
    ) || (
        env['BUCKET_NAME'] !== "$path" &&
        path.length === 0
    );
}

// =====================================================
// MAIN WORKER
// =====================================================

export default {

    async fetch(request, env) {

        // -------------------------------------------------
        // 1. METHOD VALIDATION
        // -------------------------------------------------

        if (!['GET', 'HEAD'].includes(request.method)) {

            return new Response(null, {

                status: 405,

                statusText: "Method Not Allowed",

                headers: {
                    "Cache-Control": "no-store"
                }
            });
        }

        // -------------------------------------------------
        // 2. URL NORMALIZATION
        // -------------------------------------------------

        const url = new URL(request.url);

        url.protocol = HTTPS_PROTOCOL;

        url.port = HTTPS_PORT;

        let path = url.pathname.replace(/^\//, '');

        path = path.replace(/\/$/, '');

        // -------------------------------------------------
        // 3. BLOCK BUCKET LISTING
        // -------------------------------------------------

        if (
            isListBucketRequest(env, path) &&
            String(env['ALLOW_LIST_BUCKET']) !== "true"
        ) {

            return new Response(null, {

                status: 404,

                statusText: "Not Found",

                headers: {
                    "Cache-Control": "no-store"
                }
            });
        }

        // -------------------------------------------------
        // 4. RCLONE CONFIGURATION
        // -------------------------------------------------

        const rcloneDownload =
            String(env["RCLONE_DOWNLOAD"]) === 'true';

        // -------------------------------------------------
        // 5. B2 ENDPOINT ROUTING
        // -------------------------------------------------

        switch (env['BUCKET_NAME']) {

            case "$path":

                url.hostname = env['B2_ENDPOINT'];

                break;

            case "$host":

                url.hostname =
                    url.hostname.split('.')[0] +
                    '.' +
                    env['B2_ENDPOINT'];

                break;

            default:

                url.hostname =
                    env['BUCKET_NAME'] +
                    "." +
                    env['B2_ENDPOINT'];

                break;
        }

        // -------------------------------------------------
        // 6. REQUEST HEADERS
        // -------------------------------------------------

        const headers = filterHeaders(
            request.headers,
            env
        );

        // -------------------------------------------------
        // 7. S3 AUTHENTICATION
        // -------------------------------------------------


const accessKeyId = String(
    env['B2_APPLICATION_KEY_ID'] || ''
).trim();

const secretAccessKey = String(
    env['B2_APPLICATION_KEY'] || ''
).trim();

if (!accessKeyId || !secretAccessKey) {
    throw new Error(
        "Missing Backblaze B2 credentials"
    );
}

const client = new AwsClient({
    accessKeyId,
    secretAccessKey,
    service: "s3",
    region: "us-east-005",
    retries: 0
});


        const requestMethod = request.method;

        // -------------------------------------------------
        // 8. RCLONE DOWNLOAD MODE
        // -------------------------------------------------

        if (rcloneDownload) {

            if (env['BUCKET_NAME'] === "$path") {

                url.pathname =
                    path.replace(/^file\//, "");

            } else {

                url.pathname =
                    path.replace(/^file\/[^/]+\//, "");
            }
        }

        // -------------------------------------------------
        // 9. SIGN REQUEST
        // -------------------------------------------------

        const signedRequest = await client.sign(

            url.toString(),

            {
                method: 'GET',

                headers: headers
            }
        );

        // -------------------------------------------------
        // 10. RANGE REQUEST HANDLING
        // -------------------------------------------------

        if (signedRequest.headers.has("range")) {

            let attempts = RANGE_RETRY_ATTEMPTS;

            let response;

            do {

                const controller = new AbortController();

                response = await fetch(

                    signedRequest.url,

                    {

                        method: signedRequest.method,

                        headers: signedRequest.headers,

                        signal: controller.signal
                    }
                );

                if (response.headers.has("content-range")) {

                    if (attempts < RANGE_RETRY_ATTEMPTS) {

                        console.log(
                            `Range retry succeeded: ${signedRequest.url}`
                        );
                    }

                    break;

                } else if (response.ok) {

                    attempts--;

                    console.error(
                        `Missing content-range. Remaining retries: ${attempts}`
                    );

                    if (attempts > 0) {

                        controller.abort();
                    }

                } else {

                    break;
                }

            } while (attempts > 0);

            if (attempts <= 0) {

                console.error(
                    `Range request failed after ${RANGE_RETRY_ATTEMPTS} attempts.`
                );
            }

            // HEAD must never be cached
            if (requestMethod === 'HEAD') {

                return applyImageCachePolicy(

                    createHeadResponse(response),

                    false
                );
            }

            // Range response is not explicitly cached here
            return applyImageCachePolicy(

                response,

                false
            );
        }

        // -------------------------------------------------
        // 11. FETCH FROM BACKBLAZE
        // -------------------------------------------------

        const response = await fetch(signedRequest);

        // -------------------------------------------------
        // 12. HEAD RESPONSE
        // -------------------------------------------------

        if (requestMethod === 'HEAD') {

            return applyImageCachePolicy(

                createHeadResponse(response),

                false
            );
        }

        // -------------------------------------------------
        // 13. IMAGE CACHE POLICY
        // -------------------------------------------------

        return applyImageCachePolicy(

            response,

            true
        );
    }
};
