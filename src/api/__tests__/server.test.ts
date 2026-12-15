import request from 'supertest';
import { createServer } from '../server';
import { getDb, initDb, closeDb } from '../../db/connection';
import { ReviewRepository } from '../../db/repositories/review-repository';

describe('API Server', () => {
  let app: ReturnType<typeof createServer>;
  const originalWebhookUrl = process.env.WEBHOOK_URL;
  const originalAuthToken = process.env.PARCEL_TRACKER_AUTH_TOKEN;
  const originalParcelApiKey = process.env.PARCEL_API_KEY;
  const originalTrmnlUuid = process.env.TRMNL_WEBHOOK_UUID;

  beforeEach(() => {
    delete process.env.WEBHOOK_URL;
    delete process.env.PARCEL_API_KEY;
    delete process.env.TRMNL_WEBHOOK_UUID;
    process.env.PARCEL_TRACKER_AUTH_TOKEN = 'test-token';
    initDb(':memory:');
    app = createServer();
  });

  afterEach(() => {
    closeDb();
    if (originalWebhookUrl) {
      process.env.WEBHOOK_URL = originalWebhookUrl;
    } else {
      delete process.env.WEBHOOK_URL;
    }
    if (originalAuthToken) {
      process.env.PARCEL_TRACKER_AUTH_TOKEN = originalAuthToken;
    } else {
      delete process.env.PARCEL_TRACKER_AUTH_TOKEN;
    }
    if (originalParcelApiKey) {
      process.env.PARCEL_API_KEY = originalParcelApiKey;
    } else {
      delete process.env.PARCEL_API_KEY;
    }
    if (originalTrmnlUuid) {
      process.env.TRMNL_WEBHOOK_UUID = originalTrmnlUuid;
    } else {
      delete process.env.TRMNL_WEBHOOK_UUID;
    }
  });

  test('GET /health returns ok', async () => {
    const response = await request(app)
      .get('/health')
      .expect(200);

    expect(response.body.status).toBe('ok');
    expect(response.body.timestamp).toBeDefined();
  });

  test('GET /health reports the delivery board queue and configuration', async () => {
    getDb().prepare(
      `INSERT INTO status_events
        (email_message_id, status, phrase, source, delivery_state, accepted_at)
       VALUES ('<accepted@example.com>', 'shipped', 'shipped', 'regex', 'accepted', ?)`
    ).run(new Date(Date.now() - 3_600_000).toISOString());
    getDb().prepare(
      `INSERT INTO status_events
        (email_message_id, status, phrase, source, delivery_state)
       VALUES ('<pending@example.com>', 'delivered', 'delivered', 'regex', 'pending')`
    ).run();

    const response = await request(app)
      .get('/health')
      .expect(200);

    expect(response.body.board).toMatchObject({
      configured: false,
      postingEnabled: true,
      pending: 1,
      blocked: 0,
    });
    expect(response.body.board.lastAcceptedAt).toBeDefined();
    expect(response.body.board.lastAcceptedAgeHours).toBeGreaterThanOrEqual(0);
  });

  test('GET /packages returns array', async () => {
    const response = await request(app)
      .get('/packages')
      .set('Authorization', 'Bearer test-token')
      .expect(200);

    expect(Array.isArray(response.body)).toBe(true);
  });

  test('browser login exchanges the access token for an HttpOnly session', async () => {
    const agent = request.agent(app);

    await agent
      .get('/')
      .set('Accept', 'text/html')
      .expect(302)
      .expect('Location', '/login');

    const login = await agent
      .post('/auth/login')
      .send({ token: 'test-token' })
      .expect(200);

    expect(login.headers['set-cookie'][0]).toContain('parcelrouter_session=');
    expect(login.headers['set-cookie'][0]).toContain('HttpOnly');
    expect(login.headers['set-cookie'][0]).toContain('SameSite=Strict');

    await agent.get('/packages').expect(200);
  });

  test('browser login rejects an invalid access token', async () => {
    await request(app)
      .post('/auth/login')
      .send({ token: 'wrong-token' })
      .expect(401);
  });

  test('dashboard API rejects missing or invalid bearer tokens', async () => {
    await request(app)
      .get('/packages')
      .expect(401);

    await request(app)
      .get('/packages')
      .set('Authorization', 'Bearer wrong-token')
      .expect(401);
  });

  test('dashboard API fails closed when auth token is not configured', async () => {
    delete process.env.PARCEL_TRACKER_AUTH_TOKEN;
    const unauthenticatedApp = createServer();

    await request(unauthenticatedApp)
      .get('/packages')
      .expect(503);
  });

  test('GET /review returns pending review items', async () => {
    const reviewRepo = new ReviewRepository(getDb());
    reviewRepo.create({
      trackingNumber: '123456789012',
      carrier: 'FedEx',
      confidence: 'medium',
      reason: 'Needs review',
    });

    const response = await request(app)
      .get('/review')
      .set('Authorization', 'Bearer test-token')
      .expect(200);

    expect(response.body).toHaveLength(1);
    expect(response.body[0].trackingNumber).toBe('123456789012');
  });

  test('POST /review/:id/approve creates package', async () => {
    const reviewRepo = new ReviewRepository(getDb());
    const item = reviewRepo.create({
      trackingNumber: '123456789012',
      carrier: 'FedEx',
      confidence: 'medium',
      reason: 'Needs review',
      productName: 'Possible package',
    });

    const response = await request(app)
      .post(`/review/${item.id}/approve`)
      .set('Authorization', 'Bearer test-token')
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.package.trackingNumber).toBe('123456789012');

    const packages = await request(app)
      .get('/packages')
      .set('Authorization', 'Bearer test-token')
      .expect(200);
    expect(packages.body).toHaveLength(1);

    const stats = await request(app)
      .get('/stats')
      .set('Authorization', 'Bearer test-token')
      .expect(200);
    expect(stats.body.packagesCreated).toBe(1);
  });

  test('POST /review/:id/ignore removes item from pending queue', async () => {
    const reviewRepo = new ReviewRepository(getDb());
    const item = reviewRepo.create({
      trackingNumber: '123456789012',
      carrier: 'FedEx',
      confidence: 'medium',
      reason: 'Needs review',
    });

    const response = await request(app)
      .post(`/review/${item.id}/ignore`)
      .set('Authorization', 'Bearer test-token')
      .expect(200);

    expect(response.body.success).toBe(true);

    const review = await request(app)
      .get('/review')
      .set('Authorization', 'Bearer test-token')
      .expect(200);
    expect(review.body).toHaveLength(0);
  });
});
