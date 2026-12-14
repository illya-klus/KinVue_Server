import { base, amqp, http, nonempty } from "./base.ts";
import { checkS3Keys, s3Fields } from "./s3.ts";
export const transcodeWorkerConfigSchema = base
  .extend({
    RABBITMQ_URL: amqp,
    ...s3Fields,
    MOVIE_SERVICE_URL: http,
    MOVIE_INTERNAL_TOKEN: nonempty.default("local-movie-internal-token"),
  })
  .superRefine(checkS3Keys);
