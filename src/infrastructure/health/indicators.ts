import { GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { DataSource } from "typeorm";
import { HealthIndicator } from "../../application/ports";

export class PostgresHealthIndicator implements HealthIndicator {
  readonly name = "postgres";
  constructor(private readonly dataSource: DataSource) {}

  async check(): Promise<void> {
    await this.dataSource.query("SELECT 1");
  }
}

export class SqsHealthIndicator implements HealthIndicator {
  readonly name = "sqs";
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async check(): Promise<void> {
    await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: this.queueUrl, AttributeNames: ["QueueArn"] }));
  }
}
