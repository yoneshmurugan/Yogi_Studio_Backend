const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, GetCommand } = require("@aws-sdk/lib-dynamodb");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function test() {
  const command = new GetCommand({
    TableName: "YogiStudioData-prod",
    Key: {
      PK: "PHONE#+919965931777",
      SK: "EVENT#71378047-c944-4aff-aea2-c85f6165008a"
    }
  });
  
  try {
    const res = await docClient.send(command);
    const item = res.Item;
    delete item.folders; // Don't print massive folders string
    console.log("Item:", JSON.stringify(item, null, 2));
  } catch(e) {
    console.error("Error:", e);
  }
}
test();
