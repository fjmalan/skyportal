import { createBuilder, ContainerLifetime, CertificateTrustScope, EndpointProperty } from './.modules/aspire.js';
import { execSync } from 'child_process';
import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve } from 'path';

const builder = await createBuilder();

// --- Configuration ---
const devMode = process.env.DEV !== '0';
const pgUser = 'skyportal';
const pgPassword = 'skyportal';
const pgDatabase = 'skyportal';
const appPort = 5100;
const gatewayPort = 5001;

// --- Generate config.yaml ---
const projectRoot = resolve(import.meta.dirname, '..');
const configPath = resolve(projectRoot, 'config.yaml');
const persistentDataRoot = resolve(projectRoot, 'persistentdata');

const configYaml = `database:
  database: ${pgDatabase}
  host: host.docker.internal
  port: 5432
  user: ${pgUser}
  password: ${pgPassword}

server:
  public_url: http://localhost:${gatewayPort}
  port: ${gatewayPort}
  auth:
    debug_login: true
    google_oauth2_key: fake-key

ports:
  app: ${gatewayPort}
  app_internal: ${appPort}

misc:
  dustmap_folder: ${resolve(persistentDataRoot, 'dustmap')}

analysis_services:
  analysis_folder: ${resolve(persistentDataRoot, 'analysis')}

comments_folder: ${resolve(persistentDataRoot, 'comments')}
localizations_folder: ${resolve(persistentDataRoot, 'localizations')}
photometric_series_folder: ${resolve(persistentDataRoot, 'phot_series')}
`;

writeFileSync(configPath, configYaml);

// --- Fill Jinja2 templates ---
try {
    const fillConfValuesCommand =
        `find -L . -name '[^.]*.template' | grep -Ev "node_modules|doc|docs|.venv" | xargs .venv/bin/python baselayer/tools/fill_conf_values.py --config=config.yaml`;
    execSync(fillConfValuesCommand, {
        cwd: projectRoot,
        env: {
            ...process.env,
            PATH: `${process.env.HOME}/.local/bin:${process.env.PATH}`,
            PYTHONPATH: ".",
        },
        stdio: 'pipe',
    });
} catch (e: any) {
    console.warn('Warning: fill_conf_values.py failed:', e.stderr?.toString().trim());
}

// --- Ensure run/ directory exists for ZMQ IPC sockets ---
const runDir = resolve(projectRoot, 'run');
if (!existsSync(runDir)) {
    mkdirSync(runDir, { recursive: true });
}

// --- PostgreSQL ---
const pgUserParam = await builder.addParameter("pg-user", { value: pgUser });
const pgPasswordParam = await builder.addParameter("pg-password", { value: pgPassword, secret: true });

const postgres = await builder.addPostgres("postgres", {
    userName: pgUserParam,
    password: pgPasswordParam,
    port: 5432,
});

await postgres.withDataVolume();
await postgres.withLifetime(ContainerLifetime.Persistent);

if (process.env.PGWEB !== '0') {
    await postgres.withPgWeb();
}

const db = await postgres.addDatabase(pgDatabase);

// --- Helper: add a containerized Python service ---
async function addService(name: string, script: string, extraArgs: string[] = []) {
    const svc = await builder.addDockerfile(name, "..", { dockerfilePath: "aspire/Dockerfile.service" });
    await svc.withArgs([script, "--config=config.yaml", ...extraArgs]);
    await svc.withBindMount(resolve(projectRoot, "config.yaml"), "/skyportal/config.yaml");
    await svc.withBindMount(resolve(projectRoot, "run"), "/skyportal/run");
    await svc.withReference(db);
    await svc.withOtlpExporter();
    await svc.withCertificateTrustScope(CertificateTrustScope.System);
    await svc.withEnvironment("OTEL_EXPORTER_OTLP_CERTIFICATE", "/usr/lib/ssl/aspire/cert.pem");
    await svc.withEnvironment("SKIP_MIGRATION_CHECK", "1");

    if (devMode) {
        await svc.withBindMount(projectRoot, "/skyportal");
        await svc.withBindMount(projectRoot, projectRoot);
    }

    return svc;
}

// --- Baselayer core services ---
const migrationManager = await addService("migration-manager",
    "baselayer/services/migration_manager/migration_manager.py");
await migrationManager.waitFor(db);

const zmqInPort = 64200;
const zmqOutPort = 64201;

const messageProxy = await addService("message-proxy",
    "baselayer/services/message_proxy/message_proxy.py");
await messageProxy.waitFor(migrationManager);
await messageProxy.withEnvironment("ZMQ_BIND_IN", `tcp://0.0.0.0:${zmqInPort}`);
await messageProxy.withEnvironment("ZMQ_BIND_OUT", `tcp://0.0.0.0:${zmqOutPort}`);
await messageProxy.withEndpoint({ name: "zmq-in", port: zmqInPort, targetPort: zmqInPort, scheme: "tcp" });
await messageProxy.withEndpoint({ name: "zmq-out", port: zmqOutPort, targetPort: zmqOutPort, scheme: "tcp" });

const zmqInEndpoint = await messageProxy.getEndpoint("zmq-in");
const zmqOutEndpoint = await messageProxy.getEndpoint("zmq-out");
const zmqInUrl = await zmqInEndpoint.property(EndpointProperty.Url);
const zmqOutUrl = await zmqOutEndpoint.property(EndpointProperty.Url);

const websocket = await addService("websocket",
    "baselayer/services/websocket_server/websocket_server.py");
await websocket.waitFor(migrationManager);
await websocket.withEnvironment("ZMQ_CONNECT_OUT", zmqOutUrl);
await websocket.withEndpoint({ name: "http", scheme: "http", targetPort: 64000, isExternal: false });

const fakeOauth = await addService("fake-oauth2",
    "baselayer/services/fake_oauth2/fake_oauth2.py");
await fakeOauth.waitFor(migrationManager);
await fakeOauth.withEndpoint({ name: "http", scheme: "http", targetPort: 63000, isExternal: false });

const statusServer = await addService("status-server",
    "baselayer/services/status_server/status_server.py");

const fakeOauthInternalEndpoint = await fakeOauth.getEndpoint("http");
const fakeOauthUrl = await fakeOauthInternalEndpoint.property(EndpointProperty.Url);

const app = await addService("app",
    "baselayer/services/app/app.py", ["--process=0", "--debug"]);
await app.waitFor(migrationManager);
await app.waitFor(messageProxy);
await app.waitFor(websocket);
await app.withEnvironment("APP_LISTEN_ADDRESS", "0.0.0.0");
await app.withEnvironment("ZMQ_CONNECT_IN", zmqInUrl);
await app.withEnvironment("FAKE_OAUTH_BASE_URL", fakeOauthUrl);
await app.withEndpoint({ name: "http", scheme: "http", targetPort: appPort, isExternal: false });

const rspack = await addService("rspack",
    "baselayer/services/rspack/rspack.py", ["--debug"]);

const cron = await addService("cron",
    "baselayer/services/cron/cron.py");
await cron.waitFor(migrationManager);

// --- YARP Gateway ---
const websocketEndpoint = await websocket.getEndpoint("http");
const appEndpoint = await app.getEndpoint("http");

const gateway = await builder.addYarp("gateway");
await gateway.withHostPort({ port: gatewayPort });
await gateway.withExternalHttpEndpoints();

await gateway.withConfiguration(async (yarp) => {
    (await yarp.addRoute("/fakeoauth2/{**catch-all}", fakeOauthInternalEndpoint))
        .withTransformUseOriginalHostHeader();
    (await yarp.addRoute("/websocket/{**catch-all}", websocketEndpoint))
        .withTransformUseOriginalHostHeader();
    (await yarp.addCatchAllRoute(appEndpoint))
        .withTransformUseOriginalHostHeader();
});

const gatewayHttpEndpoint = await gateway.getEndpoint("http");
const gatewayUrl = await gatewayHttpEndpoint.property(EndpointProperty.Url);
await app.withEnvironment("PUBLIC_BASE_URL", `http://localhost:${gatewayPort}`);

// --- SkyPortal background services ---

// Services that expose HTTP endpoints for inter-service communication
const notificationQueue = await addService("notification-queue",
    "services/notification_queue/notification_queue.py");
await notificationQueue.waitFor(app);
await notificationQueue.withHttpEndpoint({ port: 64610, targetPort: 64610 });

const tnsRetrievalQueue = await addService("tns-retrieval-queue",
    "services/tns_retrieval_queue/tns_retrieval_queue.py");
await tnsRetrievalQueue.waitFor(app);
await tnsRetrievalQueue.withHttpEndpoint({ port: 64810, targetPort: 64810 });

const slack = await addService("slack", "services/slack/slack.py");
await slack.waitFor(app);
await slack.withHttpEndpoint({ port: 64100, targetPort: 64100 });

// Get endpoint references for inter-service wiring
const notificationQueueEndpoint = await notificationQueue.getEndpoint("http");
const notificationQueueUrl = await notificationQueueEndpoint.property(EndpointProperty.Url);

const tnsRetrievalEndpoint = await tnsRetrievalQueue.getEndpoint("http");
const tnsRetrievalUrl = await tnsRetrievalEndpoint.property(EndpointProperty.Url);

const slackEndpoint = await slack.getEndpoint("http");
const slackUrl = await slackEndpoint.property(EndpointProperty.Url);

// Services with inter-service dependencies
const healthMonitor = await addService("health-monitor",
    "services/health_monitor/health_monitor.py");
await healthMonitor.waitFor(app);
await healthMonitor.withEnvironment("APP_HOST", "app");

const sharingServiceQueue = await addService("sharing-service-submission-queue",
    "services/sharing_service_submission_queue/sharing_service_submission_queue.py");
await sharingServiceQueue.waitFor(app);
await sharingServiceQueue.withEnvironment("TNS_RETRIEVAL_URL", tnsRetrievalUrl);

const watchList = await addService("watch-list", "services/watch_list/watch_list.py");
await watchList.waitFor(app);
await watchList.withEnvironment("NOTIFICATION_QUEUE_URL", notificationQueueUrl);

const notificationQueueSvc = notificationQueue;
await notificationQueueSvc.withEnvironment("SLACK_MICROSERVICE_URL", slackUrl);

// Simple background services (no inter-service HTTP calls)
const simpleBgServices = [
    "facility_queue",
    "observation_plan_queue",
    "thumbnail_queue",
    "gcn_service",
    "recurring_apis",
    "reminders",
    "pdl_service",
];

for (const svcName of simpleBgServices) {
    const svc = await addService(
        svcName.replace(/_/g, '-'),
        `services/${svcName}/${svcName}.py`
    );
    await svc.waitFor(app);
}

// --- Analysis services ---
const analysisServices = [
    "ngsf_analysis_service",
    "openai_analysis_service",
    "sn_analysis_service",
    "spectral_cube_analysis_service",
];

for (const svcName of analysisServices) {
    const svc = await addService(
        svcName.replace(/_/g, '-'),
        `services/${svcName}/${svcName}.py`
    );
    await svc.waitFor(app);
}

// --- Data seeding (optional) ---
if (process.env.DEMO_DATA !== '1') {
    const prepareSeedData = await addService("prepare-seed-data",
        "tools/prepare_seed_data.py");
    await prepareSeedData.waitFor(app);

    const loadDemoData = await addService("load-demo-data",
        "tools/data_loader.py", ["data/db_demo.yaml"]);
    await loadDemoData.withEnvironment("SKYPORTAL_HOST", gatewayUrl);
    await loadDemoData.waitFor(gateway);
    await loadDemoData.waitFor(prepareSeedData);
}

await builder.build().run();
