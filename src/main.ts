import { Actor } from 'apify';
import { log } from 'crawlee';
import express from 'express';
import bodyParser from 'body-parser';
import crypto from 'crypto';
import axios from 'axios';
import { formatDistanceToNow } from 'date-fns';

interface Input {
    mode: 'capture' | 'replay' | 'query';
    captureConfig: {
        port: number;
        captureEndpoint: string;
        validateSignatures: boolean;
        signatureHeader: string;
        signatureSecret: string;
        maxCaptureMinutes: number;
        autoStop: boolean;
    };
    replayConfig: {
        targetUrl: string;
        replayAll: boolean;
        eventIds: string[];
        filterByEventType: string;
        addReplayHeaders: boolean;
        delayBetweenRequests: number;
    };
    queryConfig: {
        filterByEventType: string;
        filterBySource: string;
        dateFrom: string;
        dateTo: string;
        limit: number;
        includePayload: boolean;
    };
    storageDatasetId?: string;
}

interface WebhookEvent {
    id: string;
    timestamp: string;
    method: string;
    path: string;
    headers: Record<string, string | string[]>;
    query: Record<string, any>;
    body: any;
    sourceIp: string;
    eventType?: string;
    signatureValid?: boolean;
}

async function captureWebhooks(input: Input): Promise<void> {
    const { captureConfig } = input;
    const app = express();

    let capturedCount = 0;
    let lastWebhookTime = Date.now();
    let serverTimeout: NodeJS.Timeout;

    // Use raw body for signature validation
    app.use(bodyParser.json({
        verify: (req: any, res, buf) => {
            req.rawBody = buf.toString('utf8');
        }
    }));

    // Capture endpoint
    app.all(captureConfig.captureEndpoint, async (req, res) => {
        try {
            lastWebhookTime = Date.now();
            capturedCount++;

            const event: WebhookEvent = {
                id: `webhook_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                timestamp: new Date().toISOString(),
                method: req.method,
                path: req.path,
                headers: req.headers as Record<string, string | string[]>,
                query: req.query,
                body: req.body,
                sourceIp: req.ip || req.socket.remoteAddress || 'unknown',
            };

            // Detect event type from common headers
            if (req.headers['x-github-event']) {
                event.eventType = `github.${req.headers['x-github-event']}`;
            } else if (req.headers['x-shopify-topic']) {
                event.eventType = `shopify.${req.headers['x-shopify-topic']}`;
            } else if (req.body?.type) {
                event.eventType = req.body.type; // Stripe-style
            }

            // Validate signature if enabled
            if (captureConfig.validateSignatures && captureConfig.signatureSecret) {
                const signature = req.headers[captureConfig.signatureHeader.toLowerCase()] as string;

                if (signature) {
                    event.signatureValid = validateWebhookSignature(
                        (req as any).rawBody || JSON.stringify(req.body),
                        signature,
                        captureConfig.signatureSecret,
                        captureConfig.signatureHeader
                    );

                    if (!event.signatureValid) {
                        log.warning('Invalid webhook signature detected', { eventId: event.id });
                    }
                }
            }

            // Store event
            await Actor.pushData(event);

            log.info(`Captured webhook #${capturedCount}`, {
                eventId: event.id,
                eventType: event.eventType,
                method: event.method,
                signatureValid: event.signatureValid,
            });

            // Respond to webhook sender
            res.status(200).json({
                success: true,
                eventId: event.id,
                message: 'Webhook captured successfully',
            });
        } catch (error: any) {
            log.error('Error capturing webhook', { error: error.message });
            res.status(500).json({ error: 'Failed to capture webhook' });
        }
    });

    // Health check endpoint
    app.get('/health', (req, res) => {
        res.json({
            status: 'running',
            capturedEvents: capturedCount,
            uptime: process.uptime(),
        });
    });

    // Start server
    const server = app.listen(captureConfig.port, () => {
        log.info(`Webhook capture server started`, {
            port: captureConfig.port,
            endpoint: captureConfig.captureEndpoint,
            maxDuration: captureConfig.maxCaptureMinutes,
        });
    });

    // Auto-stop logic
    const checkInactivity = () => {
        const inactiveMinutes = (Date.now() - lastWebhookTime) / 1000 / 60;

        if (captureConfig.autoStop && inactiveMinutes > 5) {
            log.info('Auto-stopping due to 5 minutes of inactivity');
            server.close();
            clearInterval(serverTimeout);
        }
    };

    if (captureConfig.autoStop) {
        serverTimeout = setInterval(checkInactivity, 30000); // Check every 30 seconds
    }

    // Max duration timeout
    setTimeout(
        () => {
            log.info(`Stopping capture after ${captureConfig.maxCaptureMinutes} minutes`);
            server.close();
            clearInterval(serverTimeout);
        },
        captureConfig.maxCaptureMinutes * 60 * 1000
    );

    // Wait for server to close
    await new Promise<void>((resolve) => {
        server.on('close', () => {
            log.info(`Webhook capture stopped`, { totalCaptured: capturedCount });
            resolve();
        });
    });
}

function validateWebhookSignature(
    payload: string,
    signature: string,
    secret: string,
    headerName: string
): boolean {
    try {
        // GitHub style (HMAC SHA256)
        if (headerName.toLowerCase().includes('sha256')) {
            const hmac = crypto.createHmac('sha256', secret);
            hmac.update(payload);
            const expectedSignature = `sha256=${hmac.digest('hex')}`;
            return crypto.timingSafeEqual(
                Buffer.from(signature),
                Buffer.from(expectedSignature)
            );
        }

        // Stripe style (HMAC SHA256 with timestamp)
        if (headerName.toLowerCase().includes('stripe')) {
            const elements = signature.split(',');
            const timestamp = elements.find(e => e.startsWith('t='))?.substring(2);
            const sig = elements.find(e => e.startsWith('v1='))?.substring(3);

            if (!timestamp || !sig) return false;

            const signedPayload = `${timestamp}.${payload}`;
            const hmac = crypto.createHmac('sha256', secret);
            hmac.update(signedPayload);
            const expectedSignature = hmac.digest('hex');

            return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSignature));
        }

        // Generic HMAC SHA256
        const hmac = crypto.createHmac('sha256', secret);
        hmac.update(payload);
        const expectedSignature = hmac.digest('hex');

        // Try both with and without algorithm prefix
        return (
            crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature)) ||
            crypto.timingSafeEqual(
                Buffer.from(signature),
                Buffer.from(`sha256=${expectedSignature}`)
            )
        );
    } catch (error) {
        log.error('Signature validation error', { error });
        return false;
    }
}

async function replayWebhooks(input: Input): Promise<void> {
    const { replayConfig } = input;

    if (!replayConfig.targetUrl) {
        throw new Error('Target URL is required for replay mode');
    }

    log.info('Starting webhook replay', {
        targetUrl: replayConfig.targetUrl,
        replayAll: replayConfig.replayAll,
    });

    // Fetch events to replay
    const dataset = await Actor.openDataset(input.storageDatasetId);
    const { items: allEvents } = await dataset.getData();

    let eventsToReplay = allEvents as WebhookEvent[];

    // Apply filters
    if (!replayConfig.replayAll) {
        if (replayConfig.eventIds.length > 0) {
            eventsToReplay = eventsToReplay.filter((e) =>
                replayConfig.eventIds.includes(e.id)
            );
        }

        if (replayConfig.filterByEventType) {
            eventsToReplay = eventsToReplay.filter(
                (e) => e.eventType === replayConfig.filterByEventType
            );
        }
    }

    log.info(`Replaying ${eventsToReplay.length} events`);

    let successCount = 0;
    let failCount = 0;

    for (const event of eventsToReplay) {
        try {
            const headers = { ...event.headers } as Record<string, string>;

            // Remove hop-by-hop headers
            delete headers['host'];
            delete headers['connection'];
            delete headers['content-length'];

            // Add replay header if configured
            if (replayConfig.addReplayHeaders) {
                headers['X-Webhook-Replay'] = 'true';
                headers['X-Original-Timestamp'] = event.timestamp;
                headers['X-Original-Event-ID'] = event.id;
            }

            const response = await axios({
                method: event.method.toLowerCase() as any,
                url: replayConfig.targetUrl,
                headers,
                data: event.body,
                params: event.query,
                timeout: 30000,
                validateStatus: () => true, // Accept all status codes
            });

            successCount++;

            log.info(`Replayed event ${event.id}`, {
                eventType: event.eventType,
                responseStatus: response.status,
            });

            await Actor.pushData({
                originalEventId: event.id,
                replayedAt: new Date().toISOString(),
                responseStatus: response.status,
                responseHeaders: response.headers,
                success: response.status >= 200 && response.status < 300,
            });

            // Delay between requests
            if (replayConfig.delayBetweenRequests > 0) {
                await new Promise((resolve) =>
                    setTimeout(resolve, replayConfig.delayBetweenRequests)
                );
            }
        } catch (error: any) {
            failCount++;
            log.error(`Failed to replay event ${event.id}`, { error: error.message });

            await Actor.pushData({
                originalEventId: event.id,
                replayedAt: new Date().toISOString(),
                error: error.message,
                success: false,
            });
        }
    }

    log.info('Replay complete', {
        total: eventsToReplay.length,
        success: successCount,
        failed: failCount,
    });
}

async function queryWebhooks(input: Input): Promise<void> {
    const { queryConfig } = input;

    log.info('Querying stored webhooks', { filters: queryConfig });

    // Fetch events
    const dataset = await Actor.openDataset(input.storageDatasetId);
    const { items: allEvents } = await dataset.getData();

    let results = allEvents as WebhookEvent[];

    // Apply filters
    if (queryConfig.filterByEventType) {
        results = results.filter((e) => e.eventType === queryConfig.filterByEventType);
    }

    if (queryConfig.filterBySource) {
        results = results.filter((e) => e.sourceIp === queryConfig.filterBySource);
    }

    if (queryConfig.dateFrom) {
        const fromDate = new Date(queryConfig.dateFrom);
        results = results.filter((e) => new Date(e.timestamp) >= fromDate);
    }

    if (queryConfig.dateTo) {
        const toDate = new Date(queryConfig.dateTo);
        results = results.filter((e) => new Date(e.timestamp) <= toDate);
    }

    // Sort by timestamp descending
    results.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    // Apply limit
    results = results.slice(0, queryConfig.limit);

    // Format output
    const output = results.map((event) => {
        const result: any = {
            id: event.id,
            timestamp: event.timestamp,
            eventType: event.eventType,
            method: event.method,
            path: event.path,
            sourceIp: event.sourceIp,
            signatureValid: event.signatureValid,
            age: formatDistanceToNow(new Date(event.timestamp), { addSuffix: true }),
        };

        if (queryConfig.includePayload) {
            result.headers = event.headers;
            result.query = event.query;
            result.body = event.body;
        }

        return result;
    });

    log.info(`Query returned ${output.length} events`);

    // Push results
    for (const item of output) {
        await Actor.pushData(item);
    }

    // Store summary
    await Actor.setValue('query_summary', {
        totalResults: output.length,
        filters: queryConfig,
        timestamp: new Date().toISOString(),
    });
}

async function main() {
    await Actor.init();

    try {
        const input = await Actor.getInput<Input>();

        if (!input?.mode) {
            throw new Error('Mode is required (capture, replay, or query)');
        }

        log.info('Starting Webhook Event Store', { mode: input.mode });

        switch (input.mode) {
            case 'capture':
                await captureWebhooks(input);
                break;

            case 'replay':
                await replayWebhooks(input);
                break;

            case 'query':
                await queryWebhooks(input);
                break;

            default:
                throw new Error(`Invalid mode: ${input.mode}`);
        }

        log.info('✅ Webhook Event Store complete');
    } catch (error) {
        log.error('Actor failed with error', { error });
        throw error;
    }

    await Actor.exit();
}

main();
