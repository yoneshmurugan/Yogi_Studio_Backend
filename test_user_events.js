const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand, ScanCommand } = require("@aws-sdk/lib-dynamodb");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function test() {
  console.log("Fetching events for user from YogiStudioData-prod...");
  
  try {
    const scanCommand = new ScanCommand({
      TableName: "YogiStudioData-prod",
      FilterExpression: "customerPhone = :cp OR customerPhone = :cp2",
      ExpressionAttributeValues: { 
        ":cp": "+919965931777",
        ":cp2": "9965931777"
      }
    });
    const scanRes = await docClient.send(scanCommand);
    console.log(`Found ${scanRes.Items?.length || 0} items matching customerPhone via scan.`);
    if (scanRes.Items && scanRes.Items.length > 0) {
      scanRes.Items.forEach(ev => {
         console.log("Scanned Item:", { PK: ev.PK, SK: ev.SK, id: ev.id, name: ev.eventName, GSI1_PK: ev.GSI1_PK, customerPhone: ev.customerPhone });
      });
    } else {
        // Let's scan ALL events and print their customerPhone to see what's happening
        const scanAll = new ScanCommand({
          TableName: "YogiStudioData-prod",
          FilterExpression: "begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":sk": "EVENT#" }
        });
        const allRes = await docClient.send(scanAll);
        console.log(`Found ${allRes.Items?.length || 0} total events in DB.`);
        allRes.Items.forEach(ev => {
           console.log({ PK: ev.PK, id: ev.id, name: ev.eventName, customerPhone: ev.customerPhone });
        });
    }
  } catch(e) {
    console.error("DB Error:", e);
  }
}
test();
