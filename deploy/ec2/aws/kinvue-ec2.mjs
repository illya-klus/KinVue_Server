#!/usr/bin/env node
// KinVue single-EC2 demo as code, with the AWS SDK v3. Cheapest setup that
// still runs the whole stack: one instance (2 vCPU / 8 GiB Spot by default,
// 4 vCPU / 16 GiB On-Demand with KINVUE_PRESET=demo-5d), media in S3,
// no RDS, no load balancer, no NAT, no registry.
//
//   pnpm demo:aws preflight # read-only checks and the plan, creates nothing
//   pnpm demo:aws cost      # what it would cost, launches nothing
//   pnpm demo:aws up        # bucket, role, security group, instance
//   pnpm demo:aws status    # bootstrap progress, URL, admin login
//   pnpm demo:aws deploy    # rebuild and restart on the instance (CI/CD uses it)
//   pnpm demo:aws ci-role   # GitHub OIDC role for the deploy workflows
//   pnpm demo:aws down      # remove everything this tool created
//
// Credentials come from the default AWS chain (AWS_PROFILE, env vars, SSO).
// Options (env):
//   KINVUE_PRESET                  demo-5d = On-Demand m7i-flex.xlarge, $40, 120 h
//   AWS_REGION              us-east-1
//   KINVUE_BUDGET_USD       2      hard ceiling for compute+IP+disk; sets the TTL
//   KINVUE_TTL_HOURS        48     upper bound; the budget may cut it shorter
//   KINVUE_CAPACITY         auto   auto (Spot, then On-Demand) | spot | on-demand
//   KINVUE_INSTANCE_TYPE           force one type (skips the Spot price search)
//   KINVUE_ON_DEMAND_PRICE         USD/h for a type or region not in the table
//   KINVUE_STORAGE          s3     s3 | silo (S3-compatible server on the host)
//   KINVUE_DISK_GB          30
//   KINVUE_BUDGET_EMAIL            also create an AWS Budgets alert to this address
//   KINVUE_KEEP_MEDIA       0      1 = `down` keeps the S3 bucket
//   KINVUE_SERVER_REF dev, KINVUE_CLIENT_REF main (branch or tag, pushed to
//                           the public repos), KINVUE_ADMIN_EMAIL
//   KINVUE_GITHUB_REPOS     illya-klus/KinVue_Server,illya-klus/KinVue_Client
//                           (server first; the instance clones these)
// Everything is tagged Project=kinvue-demo and named kinvue-demo*.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DeleteSecurityGroupCommand,
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSpotPriceHistoryCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  EC2Client,
  RunInstancesCommand,
  TerminateInstancesCommand,
  waitUntilInstanceRunning,
  waitUntilInstanceTerminated,
} from "@aws-sdk/client-ec2";
import {
  AddRoleToInstanceProfileCommand,
  AttachRolePolicyCommand,
  CreateInstanceProfileCommand,
  CreateOpenIDConnectProviderCommand,
  CreateRoleCommand,
  DeleteInstanceProfileCommand,
  DeleteOpenIDConnectProviderCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetInstanceProfileCommand,
  GetOpenIDConnectProviderCommand,
  GetRoleCommand,
  IAMClient,
  PutRolePolicyCommand,
  RemoveRoleFromInstanceProfileCommand,
  UpdateAssumeRolePolicyCommand,
} from "@aws-sdk/client-iam";
import {
  DeleteParametersCommand,
  GetCommandInvocationCommand,
  GetParameterCommand,
  GetParametersByPathCommand,
  SSMClient,
  SendCommandCommand,
} from "@aws-sdk/client-ssm";
import {
  AbortMultipartUploadCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketTaggingCommand,
  PutPublicAccessBlockCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import {
  BudgetsClient,
  CreateBudgetCommand,
  DeleteBudgetCommand,
} from "@aws-sdk/client-budgets";
import {
  MIN_TTL_HOURS,
  ON_DEMAND_PRICE,
  SPOT_CANDIDATES,
  onDemandPrice,
  onDemandType,
  refInLsRemote,
  renderBootstrap,
  resolveConfig,
  ttlFor as planTtl,
  upSteps,
  usd,
  IPV4_PER_HOUR,
  S3_ALLOWANCE,
} from "./plan.mjs";

const NAME = "kinvue-demo";
const DEPLOY_ROLE = `${NAME}-deploy`;
const PARAM_PREFIX = `/${NAME}`;
const SSM_CORE_POLICY = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore";
const INLINE_POLICY = `${NAME}-access`;
const GITHUB_OIDC = "token.actions.githubusercontent.com";

const env = process.env;
let config;
try {
  config = resolveConfig(env);
} catch (error) {
  process.stderr.write(`Config error: ${error.message}\n`);
  process.exit(1);
}
const {
  region,
  budgetUsd,
  capacity,
  forcedType,
  storage,
  diskGb,
  budgetEmail,
  keepMedia,
  serverRef,
  clientRef,
  adminEmail,
  githubRepos,
} = config;

const ec2 = new EC2Client({ region });
const iam = new IAMClient({ region });
const ssm = new SSMClient({ region });
const s3 = new S3Client({ region });
const sts = new STSClient({ region });
const budgets = new BudgetsClient({ region: "us-east-1" });

const log = (message = "") => process.stdout.write(`${message}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isMissing = (error) =>
  [
    "NoSuchEntity",
    "NoSuchEntityException",
    "ParameterNotFound",
    "NoSuchBucket",
    "NotFound",
    "NotFoundException",
  ].includes(error?.name) || error?.$metadata?.httpStatusCode === 404;
const ignoreMissing = (error) => {
  if (!isMissing(error)) throw error;
};
const tagList = (ttlHours) => [
  { Key: "Name", Value: NAME },
  { Key: "Project", Value: NAME },
  ...(ttlHours ? [{ Key: "ExpiresAfterHours", Value: String(ttlHours) }] : []),
];

let accountIdCache;
async function accountId() {
  accountIdCache ??= (await sts.send(new GetCallerIdentityCommand({}))).Account;
  return accountIdCache;
}
async function bucketName() {
  return `${NAME}-${await accountId()}-${region}`;
}

// ---------------------------------------------------------------- pricing

async function spotOffers() {
  const types = forcedType ? [forcedType] : SPOT_CANDIDATES;
  const result = await ec2.send(
    new DescribeSpotPriceHistoryCommand({
      InstanceTypes: types,
      ProductDescriptions: ["Linux/UNIX"],
      StartTime: new Date(),
    }),
  );
  const latest = new Map();
  for (const item of result.SpotPriceHistory ?? []) {
    const key = `${item.InstanceType}/${item.AvailabilityZone}`;
    const seen = latest.get(key);
    if (!seen || item.Timestamp > seen.Timestamp) latest.set(key, item);
  }
  return [...latest.values()]
    .map((item) => ({
      type: item.InstanceType,
      zone: item.AvailabilityZone,
      price: Number(item.SpotPrice),
    }))
    .sort((a, b) => a.price - b.price);
}

const ttlFor = (computePerHour) => planTtl(config, computePerHour);

function describePlan(label, computePerHour) {
  const { hourly, ttl, total } = ttlFor(computePerHour);
  log(
    `${label}: compute ${usd(computePerHour)}/h + IPv4 ${usd(IPV4_PER_HOUR)}/h + ${diskGb} GB gp3 = ${usd(hourly)}/h`,
  );
  log(
    `  budget ${usd(budgetUsd)} -> runs ${ttl} h, about ${usd(total)} in total`,
  );
  return ttl;
}

async function cost() {
  log(`region ${region}; prices are list prices, data transfer out of AWS is`);
  log("free up to 100 GB a month, then ~$0.09/GB.");
  if (capacity !== "on-demand") {
    const offers = await spotOffers();
    if (offers.length) {
      const best = offers[0];
      describePlan(`Spot ${best.type} in ${best.zone}`, best.price);
      log(
        `  other Spot offers: ${offers
          .slice(1, 5)
          .map((o) => `${o.type}/${o.zone} ${usd(o.price)}`)
          .join(", ")}`,
      );
    } else log("no Spot prices for the candidate types in this region");
  }
  if (capacity !== "spot") {
    const type = onDemandType(config);
    describePlan(`On-Demand ${type}`, onDemandPrice(config, type));
  }
  if (storage === "s3") log(`S3 media: allowance ${usd(S3_ALLOWANCE)}.`);
}

// --------------------------------------------------------------- network

async function liveInstances() {
  const result = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        { Name: "tag:Project", Values: [NAME] },
        {
          Name: "instance-state-name",
          Values: ["pending", "running", "stopping", "stopped"],
        },
      ],
    }),
  );
  return (result.Reservations ?? []).flatMap(
    (reservation) => reservation.Instances ?? [],
  );
}

async function defaultVpcId() {
  const result = await ec2.send(
    new DescribeVpcsCommand({
      Filters: [{ Name: "is-default", Values: ["true"] }],
    }),
  );
  const vpc = result.Vpcs?.[0];
  if (!vpc?.VpcId)
    throw new Error(
      `No default VPC in ${region}. Create one in the VPC console first.`,
    );
  return vpc.VpcId;
}

async function defaultSubnet(vpcId, zone) {
  const result = await ec2.send(
    new DescribeSubnetsCommand({
      Filters: [
        { Name: "vpc-id", Values: [vpcId] },
        { Name: "availability-zone", Values: [zone] },
        { Name: "default-for-az", Values: ["true"] },
      ],
    }),
  );
  return result.Subnets?.[0]?.SubnetId;
}

async function findSecurityGroup(vpcId) {
  const result = await ec2.send(
    new DescribeSecurityGroupsCommand({
      Filters: [
        { Name: "group-name", Values: [NAME] },
        ...(vpcId ? [{ Name: "vpc-id", Values: [vpcId] }] : []),
      ],
    }),
  );
  return result.SecurityGroups?.[0]?.GroupId;
}

async function ensureSecurityGroup(vpcId) {
  const existing = await findSecurityGroup(vpcId);
  if (existing) return existing;
  const created = await ec2.send(
    new CreateSecurityGroupCommand({
      GroupName: NAME,
      Description: "KinVue demo: public HTTP/HTTPS only (shell via SSM)",
      VpcId: vpcId,
      TagSpecifications: [{ ResourceType: "security-group", Tags: tagList() }],
    }),
  );
  await ec2.send(
    new AuthorizeSecurityGroupIngressCommand({
      GroupId: created.GroupId,
      IpPermissions: [80, 443].map((port) => ({
        IpProtocol: "tcp",
        FromPort: port,
        ToPort: port,
        IpRanges: [{ CidrIp: "0.0.0.0/0" }],
        Ipv6Ranges: [{ CidrIpv6: "::/0" }],
      })),
    }),
  );
  log(`security group ${created.GroupId} (80, 443)`);
  return created.GroupId;
}

// ------------------------------------------------------------------- S3

async function ensureBucket() {
  const Bucket = await bucketName();
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
    return Bucket;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await s3.send(
    new CreateBucketCommand({
      Bucket,
      ...(region === "us-east-1"
        ? {}
        : { CreateBucketConfiguration: { LocationConstraint: region } }),
    }),
  );
  await s3.send(
    new PutPublicAccessBlockCommand({
      Bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  await s3.send(
    new PutBucketTaggingCommand({
      Bucket,
      Tagging: { TagSet: tagList() },
    }),
  );
  // A demo keeps nothing for long: storage cost stays at cents.
  await s3.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket,
      LifecycleConfiguration: {
        Rules: [
          {
            ID: "abort-incomplete-uploads",
            Status: "Enabled",
            Filter: { Prefix: "" },
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
          {
            ID: "access-manifests",
            Status: "Enabled",
            Filter: { Prefix: "_access/" },
            Expiration: { Days: 1 },
          },
          {
            ID: "demo-media",
            Status: "Enabled",
            Filter: { Prefix: "" },
            Expiration: { Days: 7 },
          },
        ],
      },
    }),
  );
  log(`s3 bucket ${Bucket} (private, objects expire after 7 days)`);
  return Bucket;
}

async function allowBrowserOrigin(Bucket, origin) {
  // Browser PUTs upload parts and GETs HLS straight from S3 via signed URLs.
  await s3.send(
    new PutBucketCorsCommand({
      Bucket,
      CORSConfiguration: {
        CORSRules: [
          {
            AllowedOrigins: [origin],
            AllowedMethods: ["GET", "HEAD", "PUT"],
            AllowedHeaders: ["*"],
            ExposeHeaders: ["ETag"],
            MaxAgeSeconds: 3600,
          },
        ],
      },
    }),
  );
  log(`s3 CORS allows ${origin}`);
}

async function emptyAndDeleteBucket() {
  const Bucket = await bucketName();
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (keepMedia) {
    log(`s3 bucket ${Bucket} kept (KINVUE_KEEP_MEDIA=1)`);
    return;
  }
  const uploads = await s3.send(new ListMultipartUploadsCommand({ Bucket }));
  for (const upload of uploads.Uploads ?? [])
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket,
        Key: upload.Key,
        UploadId: upload.UploadId,
      }),
    );
  let ContinuationToken;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket, ContinuationToken }),
    );
    const keys = (page.Contents ?? []).map((object) => ({ Key: object.Key }));
    if (keys.length)
      await s3.send(
        new DeleteObjectsCommand({
          Bucket,
          Delete: { Objects: keys, Quiet: true },
        }),
      );
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  await s3.send(new DeleteBucketCommand({ Bucket }));
  log(`s3 bucket ${Bucket} emptied and deleted`);
}

// ------------------------------------------------------------------ IAM

async function ensureRole(RoleName, description, trustPolicy) {
  try {
    await iam.send(new GetRoleCommand({ RoleName }));
    await iam.send(
      new UpdateAssumeRolePolicyCommand({
        RoleName,
        PolicyDocument: JSON.stringify(trustPolicy),
      }),
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
    await iam.send(
      new CreateRoleCommand({
        RoleName,
        Description: description,
        AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
        Tags: [{ Key: "Project", Value: NAME }],
      }),
    );
    log(`iam role ${RoleName}`);
  }
}

async function ensureInstanceProfile(bucket) {
  await ensureRole(
    NAME,
    "KinVue demo EC2: SSM shell, its /kinvue-demo parameters, its media bucket",
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service: "ec2.amazonaws.com" },
          Action: "sts:AssumeRole",
        },
      ],
    },
  );
  await iam.send(
    new AttachRolePolicyCommand({ RoleName: NAME, PolicyArn: SSM_CORE_POLICY }),
  );
  const statements = [
    {
      Effect: "Allow",
      Action: ["ssm:PutParameter"],
      Resource: `arn:aws:ssm:${region}:*:parameter${PARAM_PREFIX}/*`,
    },
  ];
  if (bucket)
    statements.push(
      {
        Effect: "Allow",
        Action: ["s3:ListBucket", "s3:ListBucketMultipartUploads"],
        Resource: `arn:aws:s3:::${bucket}`,
      },
      {
        Effect: "Allow",
        Action: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:AbortMultipartUpload",
          "s3:ListMultipartUploadParts",
        ],
        Resource: `arn:aws:s3:::${bucket}/*`,
      },
    );
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: NAME,
      PolicyName: INLINE_POLICY,
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: statements,
      }),
    }),
  );
  try {
    await iam.send(
      new GetInstanceProfileCommand({ InstanceProfileName: NAME }),
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
    await iam.send(
      new CreateInstanceProfileCommand({ InstanceProfileName: NAME }),
    );
    await iam.send(
      new AddRoleToInstanceProfileCommand({
        InstanceProfileName: NAME,
        RoleName: NAME,
      }),
    );
    log(`instance profile ${NAME}`);
  }
}

async function deleteRole(RoleName, policyNames = [], managed = []) {
  for (const PolicyArn of managed)
    await iam
      .send(new DetachRolePolicyCommand({ RoleName, PolicyArn }))
      .catch(ignoreMissing);
  for (const PolicyName of policyNames)
    await iam
      .send(new DeleteRolePolicyCommand({ RoleName, PolicyName }))
      .catch(ignoreMissing);
  await iam.send(new DeleteRoleCommand({ RoleName })).catch(ignoreMissing);
}

async function ciRole() {
  const account = await accountId();
  const providerArn = `arn:aws:iam::${account}:oidc-provider/${GITHUB_OIDC}`;
  try {
    await iam.send(
      new GetOpenIDConnectProviderCommand({
        OpenIDConnectProviderArn: providerArn,
      }),
    );
  } catch (error) {
    if (!isMissing(error)) throw error;
    await iam.send(
      new CreateOpenIDConnectProviderCommand({
        Url: `https://${GITHUB_OIDC}`,
        ClientIDList: ["sts.amazonaws.com"],
        Tags: [{ Key: "Project", Value: NAME }],
      }),
    );
    log(`github oidc provider ${providerArn}`);
  }
  const subjects = githubRepos.flatMap((repo) => [
    `repo:${repo}:ref:refs/heads/dev`,
    `repo:${repo}:ref:refs/heads/main`,
  ]);
  await ensureRole(
    DEPLOY_ROLE,
    "GitHub Actions: deploy the KinVue demo through SSM",
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Federated: providerArn },
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: { [`${GITHUB_OIDC}:aud`]: "sts.amazonaws.com" },
            StringLike: { [`${GITHUB_OIDC}:sub`]: subjects },
          },
        },
      ],
    },
  );
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: DEPLOY_ROLE,
      PolicyName: INLINE_POLICY,
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: ["ec2:DescribeInstances", "ssm:GetCommandInvocation"],
            Resource: "*",
          },
          {
            Effect: "Allow",
            Action: "ssm:SendCommand",
            Resource: `arn:aws:ssm:${region}::document/AWS-RunShellScript`,
          },
          {
            Effect: "Allow",
            Action: "ssm:SendCommand",
            Resource: `arn:aws:ec2:${region}:${account}:instance/*`,
            Condition: {
              StringEquals: { "ssm:resourceTag/Project": NAME },
            },
          },
          {
            Effect: "Allow",
            Action: ["ssm:GetParametersByPath", "ssm:GetParameter"],
            Resource: `arn:aws:ssm:${region}:${account}:parameter${PARAM_PREFIX}*`,
          },
        ],
      }),
    }),
  );
  log("");
  log("Deploy role ready. In each GitHub repo set the Actions variables:");
  log(`  AWS_DEPLOY_ROLE_ARN = arn:aws:iam::${account}:role/${DEPLOY_ROLE}`);
  log(`  AWS_REGION          = ${region}`);
  log(`Trusted branches: ${subjects.join(", ")}`);
}

async function deleteCiRole() {
  await deleteRole(DEPLOY_ROLE, [INLINE_POLICY]);
  const providerArn = `arn:aws:iam::${await accountId()}:oidc-provider/${GITHUB_OIDC}`;
  try {
    const provider = await iam.send(
      new GetOpenIDConnectProviderCommand({
        OpenIDConnectProviderArn: providerArn,
      }),
    );
    // Only remove the provider if this tool created it.
    if (provider.Tags?.some((t) => t.Key === "Project" && t.Value === NAME))
      await iam.send(
        new DeleteOpenIDConnectProviderCommand({
          OpenIDConnectProviderArn: providerArn,
        }),
      );
  } catch (error) {
    ignoreMissing(error);
  }
}

// -------------------------------------------------------------- budget

async function ensureBudgetAlert() {
  if (!budgetEmail) return;
  const AccountId = await accountId();
  const subscriber = [{ SubscriptionType: "EMAIL", Address: budgetEmail }];
  try {
    await budgets.send(
      new CreateBudgetCommand({
        AccountId,
        Budget: {
          BudgetName: NAME,
          BudgetType: "COST",
          TimeUnit: "MONTHLY",
          BudgetLimit: { Amount: String(budgetUsd), Unit: "USD" },
        },
        NotificationsWithSubscribers: [
          {
            Notification: {
              NotificationType: "ACTUAL",
              ComparisonOperator: "GREATER_THAN",
              Threshold: 80,
              ThresholdType: "PERCENTAGE",
            },
            Subscribers: subscriber,
          },
          {
            Notification: {
              NotificationType: "FORECASTED",
              ComparisonOperator: "GREATER_THAN",
              Threshold: 100,
              ThresholdType: "PERCENTAGE",
            },
            Subscribers: subscriber,
          },
        ],
      }),
    );
    log(`aws budget ${NAME}: ${usd(budgetUsd)}/month, email alerts`);
  } catch (error) {
    if (error?.name !== "DuplicateRecordException") throw error;
  }
}

async function deleteBudgetAlert() {
  await budgets
    .send(
      new DeleteBudgetCommand({
        AccountId: await accountId(),
        BudgetName: NAME,
      }),
    )
    .catch(ignoreMissing);
}

// ------------------------------------------------------------- params

async function demoParameters(withDecryption = false) {
  const values = {};
  let NextToken;
  do {
    const page = await ssm.send(
      new GetParametersByPathCommand({
        Path: PARAM_PREFIX,
        WithDecryption: withDecryption,
        NextToken,
      }),
    );
    for (const parameter of page.Parameters ?? []) {
      values[parameter.Name.slice(PARAM_PREFIX.length + 1)] = parameter.Value;
    }
    NextToken = page.NextToken;
  } while (NextToken);
  return values;
}

async function clearParameters() {
  const names = Object.keys(await demoParameters()).map(
    (name) => `${PARAM_PREFIX}/${name}`,
  );
  for (let i = 0; i < names.length; i += 10) {
    await ssm.send(
      new DeleteParametersCommand({ Names: names.slice(i, i + 10) }),
    );
  }
}

// ------------------------------------------------------------- launch

async function ubuntuAmi() {
  const result = await ssm.send(
    new GetParameterCommand({
      Name: "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id",
    }),
  );
  return result.Parameter.Value;
}

// Errors after which the next option is worth trying.
const RETRYABLE_LAUNCH =
  /InsufficientInstanceCapacity|SpotMaxPriceTooLow|MaxSpotInstanceCountExceeded|Unsupported|not supported|InstanceLimitExceeded|VcpuLimitExceeded|free tier|Free Tier|not eligible/i;

async function launchOptions(vpcId) {
  const options = [];
  if (capacity !== "on-demand") {
    for (const offer of (await spotOffers()).slice(0, 6)) {
      const subnet = await defaultSubnet(vpcId, offer.zone);
      if (!subnet) continue;
      const onDemand = ON_DEMAND_PRICE[offer.type] ?? offer.price * 3;
      options.push({
        label: `Spot ${offer.type} in ${offer.zone}`,
        type: offer.type,
        subnet,
        perHour: offer.price,
        // Interrupted rather than paying more than 1.5x today's price.
        maxPrice: Math.min(onDemand, offer.price * 1.5).toFixed(4),
      });
    }
  }
  if (capacity !== "spot") {
    const type = onDemandType(config);
    options.push({
      label: `On-Demand ${type}`,
      type,
      perHour: onDemandPrice(config, type),
    });
  }
  if (!options.length) throw new Error("No launch option in this region.");
  return options;
}

async function runInstance(option, base) {
  const { ttl } = ttlFor(option.perHour);
  if (ttl < MIN_TTL_HOURS)
    throw new Error(
      `${option.label}: budget ${usd(budgetUsd)} buys only ${ttl} h. Raise KINVUE_BUDGET_USD.`,
    );
  const userData = renderBootstrap(base.raw, {
    ...base.values,
    TTL_HOURS: ttl,
  });
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await ec2.send(
        new RunInstancesCommand({
          ImageId: base.imageId,
          InstanceType: option.type,
          MinCount: 1,
          MaxCount: 1,
          ...(option.subnet
            ? {
                NetworkInterfaces: [
                  {
                    DeviceIndex: 0,
                    SubnetId: option.subnet,
                    Groups: [base.groupId],
                    AssociatePublicIpAddress: true,
                  },
                ],
              }
            : { SecurityGroupIds: [base.groupId] }),
          ...(option.maxPrice
            ? {
                InstanceMarketOptions: {
                  MarketType: "spot",
                  SpotOptions: {
                    SpotInstanceType: "one-time",
                    InstanceInterruptionBehavior: "terminate",
                    MaxPrice: option.maxPrice,
                  },
                },
              }
            : {}),
          IamInstanceProfile: { Name: NAME },
          UserData: Buffer.from(userData).toString("base64"),
          InstanceInitiatedShutdownBehavior: "terminate",
          // Hop limit 2: containers reach IMDS for the instance role (S3).
          MetadataOptions: {
            HttpTokens: "required",
            HttpEndpoint: "enabled",
            HttpPutResponseHopLimit: 2,
          },
          BlockDeviceMappings: [
            {
              DeviceName: "/dev/sda1",
              Ebs: {
                VolumeSize: diskGb,
                VolumeType: "gp3",
                DeleteOnTermination: true,
                Encrypted: true,
              },
            },
          ],
          TagSpecifications: [
            { ResourceType: "instance", Tags: tagList(ttl) },
            { ResourceType: "volume", Tags: tagList(ttl) },
          ],
        }),
      );
      return { instanceId: result.Instances[0].InstanceId, ttl };
    } catch (error) {
      // A new instance profile takes a few seconds to become usable.
      if (attempt < 15 && /instance profile/i.test(error?.message ?? "")) {
        await sleep(4000);
        continue;
      }
      throw error;
    }
  }
}

// ----------------------------------------------------------- preflight

const run = promisify(execFile);

// Does the public repo have this branch or tag? Credential helpers are off,
// so a private repo fails here exactly as it would on the instance.
async function checkRefs() {
  const targets = [
    { repo: config.serverRepo, ref: serverRef },
    { repo: config.clientRepo, ref: clientRef },
  ];
  return Promise.all(
    targets.map(async (target) => {
      try {
        const { stdout } = await run(
          "git",
          [
            "-c",
            "credential.helper=",
            "ls-remote",
            `https://github.com/${target.repo}.git`,
            `refs/heads/${target.ref}`,
            `refs/tags/${target.ref}`,
          ],
          {
            timeout: 30_000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          },
        );
        return { ...target, ok: refInLsRemote(stdout, target.ref) };
      } catch (error) {
        return {
          ...target,
          ok: false,
          detail: String(error?.stderr || error?.message || error)
            .trim()
            .split("\n")[0],
        };
      }
    }),
  );
}

// Read-only: nothing is created, changed or billed. `--no-aws` skips the AWS
// calls (refs and the plan only).
async function preflight() {
  const withAws = !process.argv.includes("--no-aws");
  const problems = [];
  const ok = (message) => log(`  ok    ${message}`);
  const fail = (message) => {
    problems.push(message);
    log(`  FAIL  ${message}`);
  };
  log(
    `preflight${config.preset ? ` (preset ${config.preset})` : ""}: nothing is created`,
  );

  if (withAws) {
    try {
      const identity = await sts.send(new GetCallerIdentityCommand({}));
      ok(`aws identity ${identity.Arn} (account ${identity.Account})`);
      ok(`region ${region}, default VPC ${await defaultVpcId()}`);
      ok(`ubuntu 24.04 ami ${await ubuntuAmi()}`);
      const existing = await liveInstances();
      if (existing.length)
        fail(
          `a demo already exists (${existing.map((i) => i.InstanceId).join(", ")}): run status or down first`,
        );
      else ok("no demo instance yet");
    } catch (error) {
      fail(
        `aws: ${error?.name ?? "Error"}: ${error?.message ?? error} (run \`aws login\` or set AWS_PROFILE)`,
      );
    }
  } else log("  skip  aws checks (--no-aws)");

  for (const ref of await checkRefs()) {
    if (ref.ok) ok(`github ${ref.repo}@${ref.ref}`);
    else
      fail(
        `github ${ref.repo}@${ref.ref} not found${ref.detail ? `: ${ref.detail}` : ""} (push it, or the repo is private)`,
      );
  }

  let option;
  try {
    option =
      capacity === "on-demand"
        ? {
            label: `On-Demand ${onDemandType(config)}`,
            perHour: onDemandPrice(config, onDemandType(config)),
          }
        : null;
    if (!option && withAws) {
      const offers = await spotOffers();
      if (offers.length)
        option = {
          label: `Spot ${offers[0].type} in ${offers[0].zone}`,
          perHour: offers[0].price,
        };
    }
    option ??= {
      label: `On-Demand ${onDemandType(config)} (upper bound; Spot not priced)`,
      perHour: onDemandPrice(config, onDemandType(config)),
    };
    const plan = ttlFor(option.perHour);
    if (plan.ttl < MIN_TTL_HOURS)
      fail(
        `budget ${usd(budgetUsd)} buys only ${plan.ttl} h of ${option.label}: raise KINVUE_BUDGET_USD`,
      );
    else
      ok(
        `budget ${usd(budgetUsd)}: ${option.label} ${usd(plan.hourly)}/h all-in -> ${plan.ttl} h (limited by ${plan.limitedBy}), about ${usd(plan.total)}`,
      );
  } catch (error) {
    fail(error.message);
  }

  if (option) {
    log("");
    log("`pnpm demo:aws up` with the same variables will:");
    upSteps(config, option).forEach((step, index) =>
      log(`  ${index + 1}. ${step}`),
    );
  }
  log("");
  if (problems.length) {
    log(`${problems.length} problem(s): fix them before \`up\`.`);
    process.exitCode = 1;
  } else log("Ready for `pnpm demo:aws up`.");
}

async function up() {
  const running = await liveInstances();
  if (running.length) {
    throw new Error(
      `Demo already exists: ${running.map((i) => i.InstanceId).join(", ")}. Run status or down.`,
    );
  }
  // The instance clones these refs; a missing one fails the bootstrap only
  // minutes after everything was created and billed.
  const refs = await checkRefs();
  if (refs.some((ref) => !ref.ok))
    throw new Error(
      `Not on GitHub: ${refs
        .filter((ref) => !ref.ok)
        .map((ref) => `${ref.repo}@${ref.ref}`)
        .join(
          ", ",
        )}. Push the branch or set KINVUE_SERVER_REF / KINVUE_CLIENT_REF.`,
    );
  log(`region ${region}, budget ${usd(budgetUsd)}, media in ${storage}`);
  const vpcId = await defaultVpcId();
  const groupId = await ensureSecurityGroup(vpcId);
  const bucket = storage === "s3" ? await ensureBucket() : "";
  await ensureInstanceProfile(bucket);
  await ensureBudgetAlert();
  await clearParameters();

  const raw = await readFile(
    fileURLToPath(new URL("../bootstrap.sh", import.meta.url)),
    "utf8",
  );
  const base = {
    groupId,
    imageId: await ubuntuAmi(),
    raw,
    values: {
      REGION: region,
      PARAM_PREFIX,
      SERVER_REF: serverRef,
      CLIENT_REF: clientRef,
      SERVER_REPO: config.serverRepo,
      CLIENT_REPO: config.clientRepo,
      ADMIN_EMAIL: adminEmail,
      STORAGE: storage,
      S3_BUCKET: bucket,
    },
  };

  let launched;
  for (const option of await launchOptions(vpcId)) {
    try {
      log(`trying ${option.label} (${usd(option.perHour)}/h)…`);
      launched = { ...(await runInstance(option, base)), option };
      break;
    } catch (error) {
      if (!RETRYABLE_LAUNCH.test(`${error?.name} ${error?.message}`))
        throw error;
      log(`  not available: ${error?.name}: ${error?.message}`);
    }
  }
  if (!launched) throw new Error("No instance could be launched.");
  const { instanceId, ttl, option } = launched;
  describePlan(option.label, option.perHour);
  log(`instance ${instanceId} launching…`);
  await waitUntilInstanceRunning(
    { client: ec2, maxWaitTime: 300 },
    { InstanceIds: [instanceId] },
  );
  const [instance] = await liveInstances();
  const ip = instance.PublicIpAddress;
  const appOrigin = `https://app-${ip.replaceAll(".", "-")}.sslip.io`;
  if (bucket) await allowBrowserOrigin(bucket, appOrigin);
  log(`running at ${ip}, self-destructs after ${ttl} h`);
  log();
  log(`App (after bootstrap): ${appOrigin}`);
  log(
    "Bootstrap builds everything on the instance: ~15-25 min. Follow it with:",
  );
  log("  pnpm demo:aws status");
  log(
    `Shell (no SSH, via SSM): aws ssm start-session --region ${region} --target ${instanceId}`,
  );
  log("Logs: /var/log/kinvue-bootstrap.log, /var/log/kinvue-deploy.log");
}

async function status() {
  const instances = await liveInstances();
  if (!instances.length) {
    log("No demo instance.");
    return;
  }
  for (const instance of instances) {
    log(
      `${instance.InstanceId} ${instance.InstanceType} ${instance.InstanceLifecycle ?? "on-demand"} ${instance.State?.Name} ${instance.PublicIpAddress ?? "-"}`,
    );
    log(`launched ${instance.LaunchTime?.toISOString()}`);
  }
  const values = await demoParameters(true);
  log(`status:   ${values.status ?? "not reported yet"}`);
  if (values["app-url"]) log(`url:      ${values["app-url"]}`);
  if (values["admin-email"]) log(`admin:    ${values["admin-email"]}`);
  if (values["admin-password"]) log(`password: ${values["admin-password"]}`);
  if (values["server-commit"])
    log(
      `code:     server ${values["server-commit"]}, client ${values["client-commit"]}`,
    );
  if (values["expires-at"]) log(`self-destruct at: ${values["expires-at"]}`);
}

// ------------------------------------------------------------- deploy

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

async function deploy() {
  // Refs: argv (deploy <server-ref> <client-ref>), else env, else keep current.
  const server = process.argv[3] ?? env.KINVUE_DEPLOY_SERVER_REF ?? "";
  const client = process.argv[4] ?? env.KINVUE_DEPLOY_CLIENT_REF ?? "";
  const running = (await liveInstances()).filter(
    (instance) => instance.State?.Name === "running",
  );
  if (!running.length) {
    log("No running demo instance: nothing to deploy.");
    return;
  }
  const InstanceIds = [running[0].InstanceId];
  log(
    `deploying server ${server || "(current)"}, client ${client || "(current)"} to ${InstanceIds[0]}`,
  );
  const sent = await ssm.send(
    new SendCommandCommand({
      InstanceIds,
      DocumentName: "AWS-RunShellScript",
      Comment: "KinVue demo deploy",
      TimeoutSeconds: 600,
      Parameters: {
        executionTimeout: ["3600"],
        commands: [
          `bash /opt/kinvue/KinVue_Server/deploy/ec2/deploy.sh ${shellQuote(server)} ${shellQuote(client)}`,
        ],
      },
    }),
  );
  const CommandId = sent.Command.CommandId;
  const started = Date.now();
  let lastStatus = "";
  for (;;) {
    await sleep(15000);
    let result;
    try {
      result = await ssm.send(
        new GetCommandInvocationCommand({
          CommandId,
          InstanceId: InstanceIds[0],
        }),
      );
    } catch (error) {
      if (error?.name === "InvocationDoesNotExist") continue;
      throw error;
    }
    const minutes = Math.round((Date.now() - started) / 60000);
    const step = (await demoParameters()).status ?? "";
    if (`${result.Status} ${step}` !== lastStatus) {
      log(`[${minutes} min] ${result.Status}: ${step}`);
      lastStatus = `${result.Status} ${step}`;
    }
    if (["Pending", "InProgress", "Delayed"].includes(result.Status)) continue;
    const tail = (text) => (text ?? "").split("\n").slice(-40).join("\n");
    log(tail(result.StandardOutputContent));
    if (result.Status !== "Success") {
      process.stderr.write(tail(result.StandardErrorContent) + "\n");
      throw new Error(`deploy ${result.Status}`);
    }
    const values = await demoParameters();
    log(`deployed: ${values["app-url"] ?? ""}`);
    return;
  }
}

// --------------------------------------------------------------- down

async function down() {
  const instances = await liveInstances();
  if (instances.length) {
    const ids = instances.map((instance) => instance.InstanceId);
    await ec2.send(new TerminateInstancesCommand({ InstanceIds: ids }));
    log(`terminating ${ids.join(", ")}…`);
    await waitUntilInstanceTerminated(
      { client: ec2, maxWaitTime: 600 },
      { InstanceIds: ids },
    );
    log("instances terminated (disks deleted with them)");
  }
  const groupId = await findSecurityGroup();
  if (groupId) {
    for (let attempt = 1; ; attempt++) {
      try {
        await ec2.send(new DeleteSecurityGroupCommand({ GroupId: groupId }));
        log(`security group ${groupId} deleted`);
        break;
      } catch (error) {
        if (attempt >= 12 || error?.name !== "DependencyViolation") throw error;
        await sleep(10000);
      }
    }
  }
  await iam
    .send(
      new RemoveRoleFromInstanceProfileCommand({
        InstanceProfileName: NAME,
        RoleName: NAME,
      }),
    )
    .catch(ignoreMissing);
  await iam
    .send(new DeleteInstanceProfileCommand({ InstanceProfileName: NAME }))
    .catch(ignoreMissing);
  await deleteRole(
    NAME,
    [INLINE_POLICY, `${NAME}-parameters`],
    [SSM_CORE_POLICY],
  );
  await deleteCiRole();
  log("iam roles, instance profile and github oidc provider removed");
  await emptyAndDeleteBucket();
  await deleteBudgetAlert();
  await clearParameters();
  log("ssm parameters removed");
  log(`Done. Nothing tagged ${NAME} is left in ${region}.`);
}

const command = process.argv[2];
const commands = {
  preflight,
  cost,
  up,
  status,
  deploy,
  "ci-role": ciRole,
  down,
};
if (!commands[command]) {
  log(
    "Usage: pnpm demo:aws <preflight [--no-aws]|cost|up|status|deploy|ci-role|down>",
  );
  process.exit(1);
}
commands[command]().catch((error) => {
  process.stderr.write(
    `${error?.name ?? "Error"}: ${error?.message ?? error}\n`,
  );
  process.exit(1);
});
