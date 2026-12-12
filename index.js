
// =====================================================
// KADOO IMAGE DELIVERY WORKER
// Backblaze B2 Private Bucket
// Cloudflare Image Delivery + Cache
//
// Based on the official Backblaze implementation:
// https://github.com/backblaze-b2-samples/cloudflare-b2
// =====================================================

import { AwsClient } from 'aws4fetch';

// =====================================================
// 1. CONFIGURATION
// =====================================================

const UNSIGNABLE_HEADERS = [
    'x-forwarded-proto',
    'x-real-ip',
    'accept-encoding',

    // Conditional headers are not consistently forwarded
    'if-match',
    'if-modified-since',
    'if-none-match',
    'if-range',
    'if-unmodified-since',
];

const HTTPS_PROTOCOL = 'https:';
const HTTPS_PORT = '443';

const RANGE_RETRY_ATTEMPTS = 3;

// Browser cache: 24 hours
const BROWSER_CACHE_SECONDS = 86400;

// Cloudflare edge cache: 30 days
const CLOUDFLARE_CACHE_SECONDS = 2592000;

// =====================================================
// 2. FILTER REQUEST HEADERS
// =====================================================

function filterHeaders(headers, env) {

    return new Headers(
        Array.from(headers.entries()).filter(([name]) => {

            const headerName = name.toLowerCase();

            if (UNSIGNABLE_HEADERS.includes(headerName)) {
                return false;
            }

            if (headerName.startsWith('cf-')) {
                return false;
            }

            if (
                Array.isArray(env.ALLOWED_HEADERS) &&
                !env.ALLOWED_HEADERS.includes(headerName)
            ) {
                return false;
            }

            return true;
        })
    );
}

// =====================================================
// 3. HEAD RESPONSE
// =====================================================

function createHeadResponse(response) {

    return new Response(null, {

        headers: response.headers,

        status: response.status,

        statusText: response.statusText
    });
}

// =====================================================
// 4. CACHE POLICY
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

        // Browser cache: 24 hours

        headers.set(
            'Cache-Control',
            `public, max-age=${BROWSER_CACHE_SECONDS}, immutable`
        );

        // Generic CDN cache

        headers.set(
            'CDN-Cache-Control',
            `public, max-age=${CLOUDFLARE_CACHE_SECONDS}`
        );

        // Cloudflare-specific CDN cache

        headers.set(
            'Cloudflare-CDN-Cache-Control',
            `public, max-age=${CLOUDFLARE_CACHE_SECONDS}`
        );

    } else {

        // Never cache errors, HEAD or partial responses

        headers.set(
            'Cache-Control',
            'no-store'
        );

        headers.delete('CDN-Cache-Control');

        headers.delete('Cloudflare-CDN-Cache-Control');
    }

    return new Response(response.body, {

        status: response.status,

        statusText: response.statusText,

        headers
    });
}

// =====================================================
// 5. BUCKET LIST DETECTION
// =====================================================

function isListBucketRequest(env, path) {

    const pathSegments = path.split('/');

    return (

        env.BUCKET_NAME === '$path' &&
        pathSegments.length < 2

    ) || (

        env.BUCKET_NAME !== '$path' &&
        path.length === 0

    );
}

// =====================================================
// 6. ERROR RESPONSE
// =====================================================

function errorResponse(message, status = 500) {

    return new Response(message, {

        status,

        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        }
    });
}

// =====================================================
// 7. MAIN WORKER
// =====================================================

export default {

    async fetch(request, env) {

        try {

            // -------------------------------------------------
            // METHOD VALIDATION
            // -------------------------------------------------

            if (!['GET', 'HEAD'].includes(request.method)) {

                return errorResponse(
                    'Method Not Allowed',
                    405
                );
            }

            // -------------------------------------------------
            // ENVIRONMENT VALIDATION
            // -------------------------------------------------

            const accessKeyId = String(
                env.B2_APPLICATION_KEY_ID || ''
            ).trim();

            const secretAccessKey = String(
                env.B2_APPLICATION_KEY || ''
            ).trim();

            const endpoint = String(
                env.B2_ENDPOINT || ''
            ).trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');

            const bucketName = String(
                env.BUCKET_NAME || ''
            ).trim();

            if (
                !accessKeyId ||
                !secretAccessKey ||
                !endpoint ||
                !bucketName
            ) {

                console.error(
                    'Missing required Worker configuration'
                );

                return errorResponse(
                    'Worker configuration is incomplete',
                    500
                );
            }

            // -------------------------------------------------
            // URL NORMALIZATION
            // -------------------------------------------------

            const url = new URL(request.url);

            // B2 only supports HTTPS on port 443

            url.protocol = HTTPS_PROTOCOL;

            url.port = HTTPS_PORT;

            // Preserve the exact incoming object path.
            // Do not remove "=" or decode/rewrite path segments.

            let path = url.pathname.replace(/^\//, '');

            path = path.replace(/\/$/, '');

            // -------------------------------------------------
            // BLOCK BUCKET LISTING
            // -------------------------------------------------

            if (

                isListBucketRequest(
                    { BUCKET_NAME: bucketName },
                    path
                ) &&

                String(env.ALLOW_LIST_BUCKET) !== 'true'

            ) {

                return errorResponse(
                    'Not Found',
                    404
                );
            }

            // -------------------------------------------------
            // RCLONE CONFIGURATION
            // -------------------------------------------------

            const rcloneDownload =
                String(env.RCLONE_DOWNLOAD) === 'true';

            // -------------------------------------------------
            // B2 ENDPOINT ROUTING
            // -------------------------------------------------

            switch (bucketName) {

                case '$path':

                    url.hostname = endpoint;

                    break;

                case '$host':

                    url.hostname =
                        url.hostname.split('.')[0] +
                        '.' +
                        endpoint;

                    break;

                default:

                    url.hostname =
                        bucketName +
                        '.' +
                        endpoint;

                    break;
            }

            // -------------------------------------------------
            // FILTER REQUEST HEADERS
            // -------------------------------------------------

            const headers = filterHeaders(
                request.headers,
                env
            );

            // -------------------------------------------------
            // S3 AUTHENTICATION
            // -------------------------------------------------

            // Important:
            // Let aws4fetch detect the Backblaze region
            // from the final S3 hostname.
            //
            // For this account it should detect:
            // us-east-005
            //
            // Do not change the signed URL or Host afterward.

            const client = new AwsClient({

                accessKeyId,

                secretAccessKey,

                service: 's3',

                retries: 0

            });

            // Preserve original request method

            const requestMethod = request.method;

            // -------------------------------------------------
            // RCLONE DOWNLOAD MODE
            // -------------------------------------------------

            if (rcloneDownload) {

                if (bucketName === '$path') {

                    url.pathname =
                        path.replace(/^file\//, '');

                } else {

                    url.pathname =
                        path.replace(/^file\/[^/]+\//, '');
                }
            }

            // -------------------------------------------------
            // SIGN REQUEST
            // -------------------------------------------------

            // Preserve the official Backblaze behavior:
            // Sign HEAD requests as GET because Cloudflare
            // may transform HEAD requests upstream.

            const signedRequest = await client.sign(

                url.toString(),

                {

                    method: 'GET',

                    headers
                }
            );

            // -------------------------------------------------
            // RANGE REQUEST HANDLING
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

                            signal: controller.signal

                        }
                    );

                    if (response.headers.has('content-range')) {

                        if (attempts < RANGE_RETRY_ATTEMPTS) {

                            console.log(
                                'Range request retry succeeded'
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
                        'Range request did not return content-range'
                    );
                }

                // HEAD must never be cached

                if (requestMethod === 'HEAD') {

                    return applyImageCachePolicy(

                        createHeadResponse(response),

                        false
                    );
                }

                // Range responses are not cached by this policy

                return applyImageCachePolicy(

                    response,

                    false
                );
            }


            // -------------------------------------------------
            // FETCH FROM BACKBLAZE
            // -------------------------------------------------

            // Signature diagnostics (no secrets exposed)

            const signedUrl = new URL(signedRequest.url);

            const authorization =
                signedRequest.headers.get('authorization') || '';

            const scopeMatch = authorization.match(
                /Credential=[^/]+\/([^,]+)/
            );

            const headersMatch = authorization.match(
                /SignedHeaders=([^,]+)/
            );

            console.log('[KADOO SIG DIAGNOSTICS]', JSON.stringify({
                host: signedUrl.host,
                path: signedUrl.pathname,
                method: signedRequest.method,
                credentialScope: scopeMatch?.[1] || 'NOT_FOUND',
                signedHeaders: headersMatch?.[1] || 'NOT_FOUND',
                hasPayloadHash: signedRequest.headers.has(
                    'x-amz-content-sha256'
                ),
                hasDate: signedRequest.headers.has('x-amz-date')
            }));

            // Execute the signed request exactly once

            const response = await fetch(signedRequest);

            // -------------------------------------------------
            // UPSTREAM DIAGNOSTICS
            // -------------------------------------------------

            console.log(
                '[KADOO B2]',
                'Method:', requestMethod,
                'Status:', response.status,
                'Request ID:',
                response.headers.get('x-amz-request-id') || 'N/A'
            );

            // -------------------------------------------------
            // HEAD RESPONSE
            // -------------------------------------------------

            if (requestMethod === 'HEAD') {

                return applyImageCachePolicy(
                    createHeadResponse(response),
                    false
                );
            }

            // -------------------------------------------------
            // IMAGE DELIVERY + CACHE
            // -------------------------------------------------

            return applyImageCachePolicy(
                response,
                true
            );


            // -------------------------------------------------
            // UPSTREAM DIAGNOSTICS
            // -------------------------------------------------

            console.log(

                '[KADOO B2]',

                'Method:', requestMethod,

                'Status:', response.status,

                'Request ID:',
                response.headers.get('x-amz-request-id') || 'N/A'

            );

            // -------------------------------------------------
            // HEAD RESPONSE
            // -------------------------------------------------

            if (requestMethod === 'HEAD') {

                return applyImageCachePolicy(

                    createHeadResponse(response),

                    false
                );
            }

            // -------------------------------------------------
            // IMAGE DELIVERY + CACHE
            // -------------------------------------------------

            return applyImageCachePolicy(

                response,

                true
            );

        } catch (error) {

            // Never log credentials or signed request URLs

            console.error(
                '[KADOO B2 WORKER ERROR]',
                error.message
            );

            return errorResponse(
                'Image delivery failed',
                502
            );
        }
    }
};
