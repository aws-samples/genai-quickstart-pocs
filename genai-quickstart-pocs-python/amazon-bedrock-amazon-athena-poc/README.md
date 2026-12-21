# Amazon Bedrock Amazon Athena POC

## Overview of Solution

This is sample code demonstrating the use of Amazon Bedrock and Generative AI to use natural language questions to query relational data stores, specifically Amazon Athena. This example leverages the MOMA Open Source Database: https://github.com/MuseumofModernArt/collection.

![A gif of a screen recording show casing the Amazon Bedrock Amazon Athena POC functionality](images/demo.gif)


## Goal of this POC
The goal of this POC is to provide users with the abilitity to use Amazon Bedrock and generative AI to take natural language questions and transform them into relational database querties against Amazon Athena.
The POC comes with a basic frontend to help users stand up a proof-of-concept in just a few minutes.

The architecture & flow of the POC is as follows:
![POC Architecture & Flow](images/architecture.png 'POC Architecture')


When a user interacts with the POC, the flow is as follows:

1. The user makes a request, asking a natural language question based on the database available in Amazon Athena to the GenAI app (app.py).

1. This natural language question is passed into Amazon Bedrock, which takes the natural language question and creates a SQL query (amazon_athena_bedrock_query.py).

1. The created SQL query is then executed against your Amazon Athena database to begin retrieving the data (amazon_athena_bedrock_query.py).

1. The data is retrieved from your Amazon Athena Database and is passed back into Amazon Bedrock, to generate a natural language answer based on the retrieved data (amazon_athena_bedrock_query.py).

1. The LLM returns a natural language response to the user through the streamlit frontend based on the retrieved data (app.py).




# How to use this Repo:

## Prerequisites:

1. [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) installed and configured with access to Amazon Bedrock.

1. [Python](https://www.python.org/downloads/) v3.11 or greater. The POC runs on python. 


1. Access to Amazon Athena and the ability to create an Amazon Athena database and tables.


## Steps
1. Clone the repository to your local machine.

    ```
    git clone https://github.com/aws-samples/genai-quickstart-pocs.git
    ```
    
    The file structure of this POC is broken into these files
    
    * `requirements.txt` - all the requirements needed to get the sample application up and running.
    * `app.py` - The streamlit frontend
    
    
    * `amazon_athena_bedrock_query.py` - contains connectors into your Amazon Athena database and the interaction
    
    * `moma_examples.yaml` - contains several samples prompts that will be used to implement a few-shot prompting technique.
    
    

1. Open the repository in your favorite code editor. In the terminal, navigate to the POC's folder:
    ```zsh
    cd genai-quickstart-pocs-python/amazon-bedrock-amazon-athena-poc
    ```

1. Configure the python virtual environment, activate it & install project dependencies. *Note: each POC has it's own dependencies & dependency management.*
    ```zsh
    python -m venv .env
    source .env/bin/activate
    pip install -r requirements.txt
    ```

1. Create a .env file in the root folder of this POC. Within the .env file you just created you will need to configure the .env to contain:

    ```zsh
    profile_name=<AWS_CLI_PROFILE_NAME>
  	aws_access_key_id=<AWS_ACCESS_KEY_ID>
  	aws_secret_access_key=<AWS_SECRET_ACCESS_KEY>
  	region_name=<AWS_REGION>
  	database_name=<ATHENA_DATABASE_NAME>
  	s3_staging_dir=<S3_STAGING_DIRECTORY_BUCKET_PATH>  example -> s3://sample-bucket/
    ```


1. If you would like to use this repo with the sample data, you will need to upload the two sample data files found in the sample data directory as two individual tables to your Amazon Athena Database.

If you preferred to use your own database/tables in your Amazon Athena database, I would highly recommend reviewing the moma_examples.yaml file in the SampleData directory to see how prompts are constructed for this sample application and spend the time creating 5 - 10 prompts that resemble your dataset more closely.


1. Start the POC from your terminal
    ```zsh
    streamlit run app.py
    ```
This should start the POC and open a browser window to the application. 

## How-To Guide
For a details how-to guide for using this poc, visit [HOWTO.md](HOWTO.md)



## Read-only access for generated SQL

The SQL written by the model is checked before it is sent to Athena (`sql_validation.py`, parsed with `sqlglot`). Only one `SELECT` or `WITH ... SELECT` statement is executed. Multiple statements, DDL and DML (`DROP`, `INSERT`, `CREATE TABLE AS`, `CREATE EXTERNAL TABLE`, `ALTER`, `MSCK REPAIR`), `UNLOAD`, comments that hide a second statement, and SQL that cannot be parsed are rejected and no query is started.

This check is a second layer. A read-only `SELECT` can still read any table, view or location the identity can reach, so the IAM role and the workgroup are the primary control. Limit what the AWS identity running the app can do, so a missed case still cannot change data or export it:

- **IAM:** allow `athena:StartQueryExecution`, `athena:GetQueryExecution` and `athena:GetQueryResults` on the workgroup you use; `glue:GetDatabase`, `glue:GetDatabases`, `glue:GetTable`, `glue:GetTables` and `glue:GetPartitions` on the database; `s3:GetObject` and `s3:ListBucket` on the data bucket; and `s3:PutObject`, `s3:GetObject`, `s3:GetBucketLocation` and `s3:ListBucket` only on the query results location. Do not grant `glue:CreateTable`, `glue:UpdateTable`, `glue:DeleteTable`, or `s3:PutObject` / `s3:DeleteObject` on the data bucket. Also grant the model invoke permission the app already needs.
- **Workgroup:** create an Athena workgroup with "Override client-side settings" turned on, a fixed query result location, result encryption, and a "data usage control" per-query data scan limit. Set `athena_workgroup=<WORKGROUP_NAME>` in `.env`; the app then runs every query in that workgroup. If the variable is not set, queries run in the default workgroup as before.

**Impact on deployers:** model-generated SQL that is not a single read-only query now fails with an error instead of running. Setting `athena_workgroup` is optional. New dependency: `sqlglot` (`pip install -r requirements.txt`).
