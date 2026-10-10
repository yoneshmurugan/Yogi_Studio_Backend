const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, ScanCommand } = require("@aws-sdk/lib-dynamodb");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function check() {
  const scanCommand = new ScanCommand({
    TableName: "YogiStudioData-prod",
    FilterExpression: "begins_with(SK, :sk) AND attribute_not_exists(id)",
    ExpressionAttributeValues: { ":sk": "EVENT#" }
  });
  
  try {
    const res = await docClient.send(scanCommand);
    console.log(`Found ${res.Items?.length || 0} events missing id.`);
    console.log(JSON.stringify(res.Items, null, 2));
  } catch(e) {
    console.error("Error:", e);
  }
}
check();
