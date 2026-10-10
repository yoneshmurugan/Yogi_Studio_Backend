const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, QueryCommand } = require("@aws-sdk/lib-dynamodb");

const client = new DynamoDBClient({ region: "ap-south-1" });
const docClient = DynamoDBDocumentClient.from(client);

async function test() {
  const command = new QueryCommand({
    TableName: "YogiStudioData-prod",
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1_PK = :typePk",
    ExpressionAttributeValues: {
      ":typePk": "TYPE#EVENT"
    },
    ScanIndexForward: false
  });
  
  try {
    const res = await docClient.send(command);
    console.log(`Returned ${res.Items?.length || 0} items in one query.`);
    if (res.LastEvaluatedKey) {
      console.log("LastEvaluatedKey is PRESENT!");
    } else {
      console.log("No pagination needed.");
    }
  } catch(e) {
    console.error("Error:", e);
  }
}
test();
