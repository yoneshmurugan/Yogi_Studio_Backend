const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, ScanCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function fix() {
  console.log("Scanning for events missing GSI1_SK...");
  const scanCommand = new ScanCommand({
    TableName: "YogiStudioData-prod",
    FilterExpression: "begins_with(SK, :sk) AND attribute_not_exists(GSI1_SK)",
    ExpressionAttributeValues: { ":sk": "EVENT#" }
  });
  
  try {
    const res = await docClient.send(scanCommand);
    console.log(`Found ${res.Items?.length || 0} events missing GSI1_SK.`);
    
    for (const ev of (res.Items || [])) {
      console.log(`Fixing event: ${ev.id}`);
      const dateStr = ev.createdAt || ev.updatedAt || new Date().toISOString();
      const updateCmd = new UpdateCommand({
        TableName: "YogiStudioData-prod",
        Key: { PK: ev.PK, SK: ev.SK },
        UpdateExpression: "SET GSI1_SK = :gsiSk",
        ExpressionAttributeValues: { ":gsiSk": `DATE#${dateStr}` }
      });
      await docClient.send(updateCmd);
      console.log(`Fixed event ${ev.id}!`);
    }
    console.log("Done!");
  } catch(e) {
    console.error("Error:", e);
  }
}
fix();
