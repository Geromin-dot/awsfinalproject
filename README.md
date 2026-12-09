# Class Board

Students can read announcements, search and filter by category, bookmark posts in their browser, check upcoming deadlines, see pinned updates first, and download PDFs. The teacher dashboard supports password sign-in, publishing, editing, deleting, pinning, setting optional deadlines, and attaching one PDF of up to 2 MiB.

The Admin Console shows board totals, lets admins pin or remove announcements, and exports announcement metadata to CSV. Demo modes open both staff views without a password. AWS uses separate teacher and admin passwords.

## Run the full local demo

Use Node.js 22. Run `npm install` if dependencies are missing, then run `npm run demo`. Open http://localhost:3100 and select Teacher dashboard to begin. Posts and attachments are shared across browsers using the same local server and are stored in the ignored `.board-data` folder. The first launch includes editable sample posts.

With no server configuration, the Vercel preview opens the teacher dashboard without a password. Posts and PDFs are saved only in the current browser. Shared AWS mode uses the configured teacher password.

## Deploy the shared board to Google Cloud

This keeps the Vercel site as the browser-only prototype and adds a shared-data version on Cloud Run. The Cloud Run service uses Firestore for announcements and a private Cloud Storage bucket for PDF files. It uses the service account attached to Cloud Run; do not create or upload a service-account key.

### One website

1. In the Google Cloud project that shows the `$300 Welcome credit` under **Billing → Credits**, select that same project in the project selector. Confirm its billing account is the trial account.
2. Create one Firestore database in **Native mode** and one Cloud Storage bucket. Use the same region for Cloud Run, Firestore, and the bucket. Keep **Public access prevention** enabled on the bucket.
3. Create a dedicated runtime service account. Give it `roles/datastore.user` on the project and `roles/storage.objectUser` on the bucket. Create three Secret Manager secrets for the teacher password, admin password, and session-signing secret; grant this service account `roles/secretmanager.secretAccessor` on those secrets only.
4. In **Cloud Run → Deploy from repository**, connect this GitHub repository and deploy the `main` branch. Allow the console to enable the listed build/deploy APIs if prompted. Configure:
   - `BOARD_STORAGE` = `gcp`
   - `GOOGLE_CLOUD_PROJECT` = the selected project ID
   - `BOARD_COLLECTION` = `announcements`
   - `BOARD_BUCKET` = the private bucket name
   - Add Secret Manager references with these environment variable names: `BOARD_TEACHER_PASSWORD`, `BOARD_ADMIN_PASSWORD`, and `BOARD_SESSION_SECRET`. Do not type real passwords into the source code or commit them.
   - Set the Cloud Run service account to the dedicated runtime account.
   - Allow unauthenticated requests to the service so students can view the board; teacher/admin editing still requires the app passwords.
   - Keep minimum instances at `0` and request-based billing. This lets Cloud Run scale to zero when the site is idle.
5. Open the generated Cloud Run URL. The app checks same-origin requests against the service host automatically, so no placeholder origin is needed. Sign in as a teacher, publish a small PDF announcement, then open the site on a second device. Confirm the announcement in Firestore and the object in the private bucket; download should work through the app.
6. For the VPC item in the course plan, configure **Direct VPC egress** on the Cloud Run revision and select the project VPC/subnet, with routing limited to private IP ranges unless the instructor specifically requires all outbound internet traffic through the VPC. Avoid a Serverless VPC Access connector for this short demo because its VM instances keep incurring charges while idle.

### Two websites

Deploy a second Cloud Run service from the same repository (or the other repository) in the same project. Give each service its own `BOARD_COLLECTION`, private bucket, and teacher/admin/session secrets so the two groups' posts and files stay separate. The services share the billing account and credit. The Cloud Run service itself does not have a fixed per-deployment fee when it scales to zero; monitor Billing for total use across both services.

Keep Vercel unchanged as the existing preview. After the showcase, delete the Cloud Run services and any demo-only bucket/database you no longer need. Retain screenshots and any data required for the paper before deleting resources.

## Deploy to AWS

The template requires an AWS account with permission to create the listed resources. Review the expected EC2, public IPv4, EBS, DynamoDB backup, and S3 charges before launching.

1. Create a CloudFormation stack using [deploy/board-stack.yml](deploy/board-stack.yml). Acknowledge IAM resource creation. Wait for `CREATE_COMPLETE` and record the stack outputs.
2. Point a DNS hostname at the EC2 public IPv4 address. The IPv4 can change after a stop/start. Connect to the instance through Systems Manager Session Manager.
3. Install Node.js 22, git, and AWS CLI v2 if missing. Copy or clone this repository onto the instance, and run `npm install` and `npm run build`. Use the instance role for AWS authentication. Confirm it can read the table with `aws dynamodb scan --table-name YOUR_TABLE --max-items 1`.
4. Start Next.js as an unprivileged user via systemd. Bind the app to `127.0.0.1:3000` using `npm run start -- --hostname 127.0.0.1 --port 3000`. Set the service working directory to the repo and use a root-only service EnvironmentFile with the following values.

```dotenv
BOARD_STORAGE=aws
BOARD_ORIGIN=https://board.example.org
BOARD_TABLE=YourStackTableOutput
BOARD_BUCKET=YourStackBucketOutput
BOARD_TEACHER_PASSWORD=replace-with-a-long-random-password
BOARD_ADMIN_PASSWORD=replace-with-a-different-long-random-password
BOARD_SESSION_SECRET=replace-with-an-independent-random-secret
```

5. Install Caddy and use the same DNS hostname as `BOARD_ORIGIN` in the Caddyfile.

```caddyfile
board.example.org {
    reverse_proxy 127.0.0.1:3000
}
```

6. Verify HTTPS. Sign in and post a test announcement with a PDF, open the board in a fresh browser, download the attachment, and verify the record in DynamoDB and PDF in S3. Capture the AWS console evidence and manually draw the rubric's architecture diagram from your deployed resources.

The small classroom feed uses a DynamoDB scan. Anyone with the board URL can read announcements and their attached PDFs. After grading, retain any evidence/data you need, empty the stack's S3 bucket, and delete the stack if you no longer need the resources.

Campus photograph by [Jeremy Huang on Unsplash](https://unsplash.com/photos/historic-sandstone-building-with-arched-entryway-and-ivy-5x0rHD0iB3A).
