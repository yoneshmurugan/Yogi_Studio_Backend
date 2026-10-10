const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand } = require("@aws-sdk/lib-dynamodb");
const { decompressFolders } = require("./src/utils/helpers");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function test() {
  console.log("Fetching events from DB...");
  const command = new QueryCommand({
    TableName: "Yogi_Studio_DB",
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1_PK = :typePk",
    ExpressionAttributeValues: { ":typePk": "TYPE#EVENT" },
    ScanIndexForward: false
  });
  
  try {
    const response = await docClient.send(command);
    console.log(`Fetched ${response.Items.length} events.`);
    for (const ev of response.Items) {
      if (ev.folders) {
        try {
          decompressFolders(ev.folders);
        } catch (e) {
          console.error(`Error decompressing folders for event ${ev.id}:`, e.message);
        }
      }
    }
    console.log("Done checking. Total JSON size:", JSON.stringify(response.Items).length / 1024 / 1024, "MB");
  } catch(e) {
    console.error("DB Error:", e);
  }
}
test();
